"""Standalone, robust geocoding utility for JobMap.

Supports:
- Mapbox Places Geocoding API with disk & memory caching (optional: a rejected
  token switches Mapbox off for the rest of the run)
- Keyless fallbacks: bundled St. Louis-region gazetteer for city/place labels,
  US Census Geocoder API for street addresses, ArcGIS World Geocoder last
- Address cleaning & US metro normalization
- Bounding-box validation for US territories
- CLI usage for one-off and batch address conversion
"""

import argparse
import json
import os
import re
import threading
import time
import unicodedata
from collections import Counter
from pathlib import Path
from typing import NamedTuple
from urllib.parse import quote
import requests

from stl_gazetteer import PLACES

# Bounding box for USA (including Alaska, Hawaii, Puerto Rico)
US_MIN_LNG, US_MAX_LNG = -171.0, -66.0
US_MIN_LAT, US_MAX_LAT = 18.0, 72.0

# Downtown St. Louis and the regional search extent (same box as src/lib/geocoder.ts)
ST_LOUIS_CENTER = (-90.1994, 38.627)
ST_LOUIS_BBOX = "-91.14,37.904,-89.26,39.35"

MAPBOX_GEOCODE_URL = "https://api.mapbox.com/geocoding/v5/mapbox.places/{query}.json"
CENSUS_GEOCODE_URL = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress"
ARCGIS_GEOCODE_URL = "https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates"

CACHE_FILE = Path(__file__).resolve().parent / "geocode_cache.json"
_MEMORY_CACHE: dict[str, list[float] | None] = {}


class GeocodeResult(NamedTuple):
    """Coordinates plus how exact they are and which source produced them."""

    coords: list[float]  # [longitude, latitude]
    precision: str  # "address" for a street-level match, "approximate" for a city/place
    source: str  # "mapbox", "census", "gazetteer" or "arcgis"


# Per-run provider state. A rejected Mapbox token, or a provider that keeps
# failing, is switched off once so a dead service costs a handful of calls
# instead of one per job row.
_PROVIDER_LABELS = {"mapbox": "Mapbox", "census": "US Census geocoder", "arcgis": "ArcGIS geocoder"}
_MIN_INTERVAL_SECONDS = {"census": 0.2, "arcgis": 0.2}  # stay polite to the keyless services
_MAX_CONSECUTIVE_FAILURES = 5
_STATE_LOCK = threading.Lock()
_DISABLED: dict[str, str] = {}
_CONSECUTIVE_FAILURES: Counter[str] = Counter()
_LAST_CALL: dict[str, float] = {}
_RUN_CACHE: dict[str, GeocodeResult | None] = {}
_SOURCE_COUNTS: Counter[str] = Counter()

_REGION_STATES = {"mo": "MO", "missouri": "MO", "il": "IL", "illinois": "IL"}
_ZIP_PATTERN = re.compile(r"\b\d{5}(?:-\d{4})?\b")
# A house number opening the label or one of its comma-separated parts.
_STREET_ADDRESS_PATTERN = re.compile(r"(?:^|,)\s*\d{1,6}[a-z]?\s+[a-z0-9.'-]*[a-z]", re.IGNORECASE)
_ARCGIS_ADDRESS_TYPES = {"PointAddress", "Subaddress", "StreetAddress"}
_ARCGIS_PLACE_TYPES = {"Locality", "Postal", "PostalLoc", "PostalExt"}
_ARCGIS_MIN_SCORE = 85

# Job-board place names the Census list has no entry (or the wrong point) for.
_EXTRA_PLACES: tuple[tuple[str, str, float, float], ...] = (
    # "St. Louis, MO" means the metro on job boards: pin it downtown, not on the
    # city's geographic centroid 2.5 miles to the west.
    ("St. Louis", "MO", *ST_LOUIS_CENTER),
    ("St. Louis City", "MO", *ST_LOUIS_CENTER),
    ("Earth City", "MO", -90.4681, 38.7689),  # unincorporated business district
    ("Cahokia", "IL", -90.1555, 38.5725),  # merged into Cahokia Heights in 2021
)


def _load_cache() -> None:
    global _MEMORY_CACHE
    if CACHE_FILE.is_file():
        try:
            with open(CACHE_FILE, "r", encoding="utf-8") as f:
                _MEMORY_CACHE = json.load(f)
        except Exception:
            _MEMORY_CACHE = {}


def _save_cache() -> None:
    try:
        with open(CACHE_FILE, "w", encoding="utf-8") as f:
            json.dump(_MEMORY_CACHE, f, indent=2)
    except Exception:
        pass


_load_cache()


def normalize_address(address: str) -> str:
    """Clean and standardize an address string."""
    if not address:
        return ""
    text = unicodedata.normalize("NFKD", str(address))
    text = text.encode("ascii", "ignore").decode("ascii").strip()

    # Remove typical job scraper fluff
    text = re.sub(r"(?i)\b(remote in|hybrid in|onsite in|greater|metro area|area)\b", "", text)
    # Drop a trailing country only: "US" inside "N US Highway 67" is part of the street.
    text = re.sub(r"(?i)(^|[\s,]+)(united states of america|united states|usa|u\.s\.a\.|us)[\s,.]*$", "", text)
    text = re.sub(r"\s+", " ", text).strip(" ,.-")
    return text


def is_valid_us_coords(lng: float, lat: float) -> bool:
    """Verify that coordinates fall within the broad US boundary."""
    return US_MIN_LNG <= lng <= US_MAX_LNG and US_MIN_LAT <= lat <= US_MAX_LAT


def log_warning(message: str) -> None:
    """Print a warning; GitHub Actions surfaces it as an annotation on the run."""
    prefix = "::warning::" if os.environ.get("GITHUB_ACTIONS") == "true" else "WARNING: "
    print(f"{prefix}{message}", flush=True)


def _disable(provider: str, reason: str) -> None:
    with _STATE_LOCK:
        if provider in _DISABLED:
            return
        _DISABLED[provider] = reason
    log_warning(f"{_PROVIDER_LABELS[provider]} is disabled for the rest of this run: {reason}.")


def mapbox_available(token: str | None) -> bool:
    """True while a token is configured and Mapbox has not rejected it this run."""
    return bool(token) and "mapbox" not in _DISABLED


def note_mapbox_status(status_code: int) -> bool:
    """Record a Mapbox HTTP status; False once the token is rejected (401/403)."""
    if status_code in (401, 403):
        _disable(
            "mapbox",
            f"HTTP {status_code}, the access token was rejected (invalid, expired, or missing a scope); "
            "continuing with the keyless geocoders",
        )
        return False
    return "mapbox" not in _DISABLED


def _note_failure(provider: str, detail: str) -> None:
    with _STATE_LOCK:
        _CONSECUTIVE_FAILURES[provider] += 1
        failures = _CONSECUTIVE_FAILURES[provider]
    print(f"{_PROVIDER_LABELS[provider]} notice: {detail}")
    if failures >= _MAX_CONSECUTIVE_FAILURES:
        _disable(provider, f"{failures} consecutive failures (last: {detail})")


def _polite_pause(provider: str) -> None:
    interval = _MIN_INTERVAL_SECONDS.get(provider, 0.0)
    wait = _LAST_CALL.get(provider, 0.0) + interval - time.monotonic()
    if interval and wait > 0:
        time.sleep(wait)
    _LAST_CALL[provider] = time.monotonic()


def _get_json(provider: str, url: str, params: dict[str, object], timeout: float = 10) -> dict | None:
    """GET a provider's JSON object, or None.

    Failures log only a status code or error type, never the exception text:
    the request URL carries the Mapbox token.
    """
    if provider in _DISABLED:
        return None
    _polite_pause(provider)
    try:
        res = requests.get(url, params=params, timeout=timeout)
        status = int(res.status_code)
        if provider == "mapbox" and not note_mapbox_status(status):
            return None
        if status == 429 or status >= 500:
            _note_failure(provider, f"HTTP {status}")
            return None
        if not 200 <= status < 300:
            return None  # the service rejected this one query, not the service itself
        data = res.json()
    except (requests.RequestException, ValueError) as error:
        _note_failure(provider, type(error).__name__)
        return None
    if not isinstance(data, dict) or "error" in data:
        _note_failure(provider, "unexpected response body")
        return None
    with _STATE_LOCK:
        _CONSECUTIVE_FAILURES[provider] = 0
    return data


def _us_point(lng: object, lat: object) -> list[float] | None:
    try:
        coords = [float(lng), float(lat)]
    except (TypeError, ValueError):
        return None
    return coords if is_valid_us_coords(coords[0], coords[1]) else None


def _mapbox_lookup(query: str, token: str, types: str | None = None) -> GeocodeResult | None:
    params: dict[str, object] = {"access_token": token, "limit": 1, "autocomplete": "false", "country": "us"}
    if types:
        params["types"] = types
    data = _get_json("mapbox", MAPBOX_GEOCODE_URL.format(query=quote(query, safe="")), params)
    features = (data or {}).get("features") or []
    center = features[0].get("center") if features else None
    if not center or len(center) < 2:
        return None
    coords = _us_point(center[0], center[1])
    if coords is None:
        return None
    precision = "address" if "address" in (features[0].get("place_type") or []) else "approximate"
    return GeocodeResult(coords, precision, "mapbox")


def _census_lookup(query: str) -> GeocodeResult | None:
    """US Census one-line geocoder: street addresses only, no key."""
    data = _get_json(
        "census",
        CENSUS_GEOCODE_URL,
        {"address": query, "benchmark": "Public_AR_Current", "format": "json"},
    )
    matches = ((data or {}).get("result") or {}).get("addressMatches") or []
    if not matches:
        return None
    point = matches[0].get("coordinates") or {}
    coords = _us_point(point.get("x"), point.get("y"))
    return GeocodeResult(coords, "address", "census") if coords else None


def _arcgis_lookup(query: str, state: str) -> GeocodeResult | None:
    """ArcGIS World Geocoder (no key), limited to the St. Louis extent and `state`."""
    data = _get_json(
        "arcgis",
        ARCGIS_GEOCODE_URL,
        {
            "SingleLine": query,
            "searchExtent": ST_LOUIS_BBOX,
            "location": f"{ST_LOUIS_CENTER[0]},{ST_LOUIS_CENTER[1]}",
            "countryCode": "USA",
            "outFields": "Addr_type,RegionAbbr",
            "maxLocations": 5,
            "f": "json",
        },
    )
    for candidate in (data or {}).get("candidates") or []:
        attributes = candidate.get("attributes") or {}
        address_type = str(attributes.get("Addr_type") or "")
        if address_type in _ARCGIS_ADDRESS_TYPES:
            precision = "address"
        elif address_type in _ARCGIS_PLACE_TYPES:
            precision = "approximate"
        else:
            # POIs and street centerlines are name matches, not this location.
            continue
        try:
            score = float(candidate.get("score") or 0)
        except (TypeError, ValueError):
            continue
        if score < _ARCGIS_MIN_SCORE or str(attributes.get("RegionAbbr") or "").upper() != state:
            continue
        location = candidate.get("location") or {}
        coords = _us_point(location.get("x"), location.get("y"))
        if coords:
            return GeocodeResult(coords, precision, "arcgis")
    return None


def _place_key(name: object) -> str:
    """Collapse a place name so "O Fallon"/"O'Fallon" and "Saint Louis"/"St. Louis" compare equal."""
    text = unicodedata.normalize("NFKD", str(name or ""))
    text = text.encode("ascii", "ignore").decode("ascii").casefold()
    text = re.sub(r"[^a-z0-9]+", " ", text)
    for pattern, replacement in (
        (r"\bsainte\b", "ste"),
        (r"\bsaint\b", "st"),
        (r"\bmount\b", "mt"),
        (r"\bfort\b", "ft"),
        (r"\bair force base\b", "afb"),
    ):
        text = re.sub(pattern, replacement, text)
    return text.replace(" ", "")


_GAZETTEER: dict[tuple[str, str], tuple[float, float]] = {
    (_place_key(name), state): (lng, lat) for name, state, lng, lat in PLACES + _EXTRA_PLACES
}


def _split_place(clean: str) -> tuple[str, str | None]:
    """Split a cleaned label into (place name, "MO"/"IL" or None when it names neither state)."""
    parts = [_ZIP_PATTERN.sub("", part).strip() for part in clean.split(",")]
    parts = [part for part in parts if part]
    if not parts:
        return "", None
    place, state = parts[-1], None
    if len(parts) >= 2:
        state = _REGION_STATES.get(parts[-1].casefold())
        if state:
            place = parts[-2]
    else:
        # "St. Louis MO" without a comma
        match = re.match(r"(?i)^(.*\S)\s+(mo|il|missouri|illinois)$", place)
        if match:
            place, state = match.group(1), _REGION_STATES[match.group(2).casefold()]
    # LinkedIn-style labels: "St. Louis Metropolitan", "St. Louis City County"
    place = re.sub(r"(?i)\b(metropolitan|city county)\b", " ", place)
    return " ".join(place.split()), state


def _gazetteer_lookup(place: str, state: str | None) -> GeocodeResult | None:
    """City-level point from the bundled St. Louis-region gazetteer (no network)."""
    key = _place_key(place)
    if state is None:
        # A label without MO/IL is ambiguous, except for the metro itself ("Greater St. Louis").
        if key != "stlouis":
            return None
        state = "MO"
    point = _GAZETTEER.get((key, state))
    return GeocodeResult([point[0], point[1]], "approximate", "gazetteer") if point else None


def _resolve_location(clean: str, mapbox_token: str | None) -> GeocodeResult | None:
    if mapbox_available(mapbox_token):
        result = _mapbox_lookup(clean, str(mapbox_token))
        if result:
            return result

    place, state = _split_place(clean)
    is_street_address = bool(_STREET_ADDRESS_PATTERN.search(clean))
    if is_street_address:
        # ArcGIS is searched inside the St. Louis extent only, so it is asked just
        # for MO/IL labels; anything else would be matched to a local lookalike.
        result = _census_lookup(clean) or (_arcgis_lookup(clean, state) if state else None)
        if result:
            return result

    # City/place-only labels, and street addresses nobody matched: city level.
    result = _gazetteer_lookup(place, state)
    if result or is_street_address or not state:
        return result
    return _arcgis_lookup(clean, state)


def geocode_location(address: str, mapbox_token: str | None = None) -> GeocodeResult | None:
    """Resolve a location label to coordinates, precision and source.

    Mapbox answers while its token works. Otherwise street addresses go to the
    US Census geocoder and city/place-only labels to the bundled gazetteer, with
    the ArcGIS World Geocoder as the last keyless resort. Results, including
    misses, are cached for the run. Never raises: None means no source matched.
    """
    clean = normalize_address(address)
    if not clean:
        return None
    cache_key = clean.casefold()
    if cache_key in _RUN_CACHE:
        return _RUN_CACHE[cache_key]

    try:
        result = _resolve_location(clean, mapbox_token)
    except Exception as error:
        # A geocoder bug must cost one location, not the whole harvest.
        print(f"Geocoding notice for '{clean}': {type(error).__name__}")
        result = None
    _RUN_CACHE[cache_key] = result
    _SOURCE_COUNTS[result.source if result else "unresolved"] += 1
    return result


def geocoding_summary() -> str:
    """One log line: which sources resolved this run's distinct locations."""
    resolved = {source: count for source, count in _SOURCE_COUNTS.items() if source != "unresolved"}
    by_source = ", ".join(f"{source} {count}" for source, count in sorted(resolved.items())) or "none"
    summary = (
        f"Geocoding summary: {sum(resolved.values())} distinct locations resolved ({by_source}); "
        f"{_SOURCE_COUNTS['unresolved']} unresolved."
    )
    if _DISABLED:
        summary += " Disabled this run: " + ", ".join(_PROVIDER_LABELS[name] for name in sorted(_DISABLED)) + "."
    return summary


def reset_geocoder_state() -> None:
    """Forget per-run caches and provider switches (tests, long-lived processes)."""
    with _STATE_LOCK:
        _DISABLED.clear()
        _CONSECUTIVE_FAILURES.clear()
    _LAST_CALL.clear()
    _RUN_CACHE.clear()
    _SOURCE_COUNTS.clear()


def geocode_with_mapbox(address: str, token: str) -> list[float] | None:
    """Query Mapbox Places API for coordinates [lng, lat]."""
    clean = normalize_address(address)
    if not clean or not mapbox_available(token):
        return None

    cache_key = clean.lower()
    if cache_key in _MEMORY_CACHE:
        return _MEMORY_CACHE[cache_key]

    result = _mapbox_lookup(clean, token, types="place,locality,neighborhood,address,postcode,poi")
    if result is None:
        return None
    _MEMORY_CACHE[cache_key] = result.coords
    _save_cache()
    return result.coords


def geocode_with_census(address: str) -> list[float] | None:
    """Fallback: query free US Census Bureau Geocoder API."""
    clean = normalize_address(address)
    if not clean:
        return None

    cache_key = f"census_{clean.lower()}"
    if cache_key in _MEMORY_CACHE:
        return _MEMORY_CACHE[cache_key]

    result = _census_lookup(clean)
    if result is None:
        return None
    _MEMORY_CACHE[cache_key] = result.coords
    _save_cache()
    return result.coords


def geocode(address: str, mapbox_token: str | None = None) -> list[float] | None:
    """Primary entry point: Mapbox while its token works, then the keyless fallbacks."""
    token = mapbox_token or os.environ.get("MAPBOX_ACCESS_TOKEN") or os.environ.get("NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN")
    cache_key = normalize_address(address).lower()
    if _MEMORY_CACHE.get(cache_key):
        return _MEMORY_CACHE[cache_key]

    result = geocode_location(address, token)
    if result is None:
        return None
    _MEMORY_CACHE[cache_key] = result.coords
    _save_cache()
    return result.coords


def reverse_geocode(lng: float, lat: float, mapbox_token: str | None = None) -> str | None:
    """Return a human-readable place name for coordinates."""
    token = mapbox_token or os.environ.get("MAPBOX_ACCESS_TOKEN") or os.environ.get("NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN")
    if not mapbox_available(token):
        return None

    data = _get_json(
        "mapbox",
        MAPBOX_GEOCODE_URL.format(query=f"{lng},{lat}"),
        {"access_token": token, "limit": 1, "types": "place,locality,region"},
    )
    features = (data or {}).get("features") or []
    if features:
        return str(features[0].get("place_name", ""))
    return None


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="JobMap Geocoding Utility")
    parser.add_argument("address", nargs="?", help="Address, city, or place to geocode")
    parser.add_argument("--reverse", nargs=2, type=float, metavar=("LNG", "LAT"), help="Reverse geocode coordinates")
    args = parser.parse_args()

    if args.reverse:
        place = reverse_geocode(args.reverse[0], args.reverse[1])
        print(f"Coords {args.reverse} -> {place or 'Unknown'}")
    elif args.address:
        result = geocode(args.address)
        print(f"'{args.address}' -> {result}")
    else:
        parser.print_help()
