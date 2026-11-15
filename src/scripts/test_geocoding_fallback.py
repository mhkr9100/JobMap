"""Tests for the harvester's geocoding fallback chain. All HTTP is mocked.

Run: python -m unittest discover -s src/scripts -p "test_*.py"
"""

import contextlib
import io
import math
import sys
import types
import unittest
from collections import defaultdict
from pathlib import Path
from unittest import mock

import requests

sys.path.insert(0, str(Path(__file__).resolve().parent))

import geocode_util

try:
    import pandas as pd
    import harvest_jobs
except ImportError:  # pandas / jobspy / supabase are only installed for harvest runs
    pd = None
    harvest_jobs = None

DEAD_TOKEN = "pk.test-dead-token"
CITY_HALL = "1200 Market St, St. Louis, MO 63103"
CITY_HALL_COORDS = [-90.198427290895, 38.627409517275]


class FakeResponse:
    def __init__(self, status_code: int = 200, payload: object = None) -> None:
        self.status_code = status_code
        self._payload = {} if payload is None else payload

    @property
    def ok(self) -> bool:
        return self.status_code < 400

    def json(self) -> object:
        return self._payload


def census_match(lng: float, lat: float) -> FakeResponse:
    # Shape of a live geocoding.geo.census.gov onelineaddress response.
    return FakeResponse(200, {"result": {"addressMatches": [{"coordinates": {"x": lng, "y": lat}}]}})


def arcgis_candidates(*candidates: tuple[str, str, float, float, float]) -> FakeResponse:
    # Shape of a live geocode.arcgis.com findAddressCandidates response.
    return FakeResponse(200, {
        "candidates": [
            {
                "location": {"x": lng, "y": lat},
                "score": score,
                "attributes": {"Addr_type": addr_type, "RegionAbbr": region},
            }
            for addr_type, region, lng, lat, score in candidates
        ]
    })


class FakeHttp:
    """Stands in for requests.get: routes by host and records every call."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, dict]] = []
        self.mapbox: object = FakeResponse(401, {"message": "Not Authorized - Invalid Token"})
        self.census: object = FakeResponse(200, {"result": {"addressMatches": []}})
        self.arcgis: object = FakeResponse(200, {"candidates": []})

    def __call__(self, url: str, params: dict | None = None, **kwargs: object) -> FakeResponse:
        for provider, host in (
            ("mapbox", "api.mapbox.com"),
            ("census", "geocoding.geo.census.gov"),
            ("arcgis", "geocode.arcgis.com"),
        ):
            if host in url:
                self.calls.append((provider, url, dict(params or {})))
                response = getattr(self, provider)
                if isinstance(response, Exception):
                    raise response
                return response
        raise AssertionError(f"Unexpected HTTP request in a test: {url}")

    def count(self, provider: str) -> int:
        return sum(1 for name, _, _ in self.calls if name == provider)


class GeocodingTestCase(unittest.TestCase):
    def setUp(self) -> None:
        geocode_util.reset_geocoder_state()
        self.http = FakeHttp()
        for patcher in (
            mock.patch.object(requests, "get", self.http),
            mock.patch.object(geocode_util.time, "sleep", lambda seconds: None),
            mock.patch.object(geocode_util, "_save_cache", lambda: None),
            mock.patch.object(geocode_util, "_MEMORY_CACHE", {}),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(geocode_util.reset_geocoder_state)
        if harvest_jobs is not None:
            harvest_jobs.GEOCODE_CACHE.clear()

    def locate(self, address: str, token: str | None = None) -> tuple[geocode_util.GeocodeResult | None, str]:
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            result = geocode_util.geocode_location(address, token)
        return result, output.getvalue()


class MapboxKillSwitchTests(GeocodingTestCase):
    def test_401_disables_mapbox_after_first_call_and_falls_back(self) -> None:
        self.http.census = census_match(*CITY_HALL_COORDS)
        logs = ""
        results = []
        for address in ("Fenton, MO", "Kirkwood, MO", CITY_HALL, "Belleville, IL"):
            result, output = self.locate(address, DEAD_TOKEN)
            results.append(result)
            logs += output

        self.assertEqual(self.http.count("mapbox"), 1)
        self.assertEqual([r.source for r in results], ["gazetteer", "gazetteer", "census", "gazetteer"])
        self.assertFalse(geocode_util.mapbox_available(DEAD_TOKEN))
        warnings = [line for line in logs.splitlines() if "Mapbox" in line]
        self.assertEqual(len(warnings), 1, logs)
        self.assertIn("401", warnings[0])
        self.assertIn("disabled for the rest of this run", warnings[0])
        self.assertNotIn(DEAD_TOKEN, logs)
        self.assertIn("Disabled this run: Mapbox", geocode_util.geocoding_summary())

    def test_403_is_treated_like_401(self) -> None:
        self.http.mapbox = FakeResponse(403, {"message": "Forbidden"})
        first, _ = self.locate("Clayton, MO", DEAD_TOKEN)
        second, _ = self.locate("Alton, IL", DEAD_TOKEN)
        self.assertEqual((first.source, second.source), ("gazetteer", "gazetteer"))
        self.assertEqual(self.http.count("mapbox"), 1)

    def test_working_token_keeps_using_mapbox(self) -> None:
        self.http.mapbox = FakeResponse(200, {"features": [{"center": [-90.45, 38.51], "place_type": ["place"]}]})
        first, _ = self.locate("Fenton, MO", "pk.test-live-token")
        second, _ = self.locate("Kirkwood, MO", "pk.test-live-token")
        self.assertEqual((first.source, second.source), ("mapbox", "mapbox"))
        self.assertEqual(first.precision, "approximate")
        self.assertEqual(self.http.count("mapbox"), 2)
        self.assertEqual(len(self.http.calls), 2)

    def test_building_resolver_helpers_stop_after_rejection(self) -> None:
        self.assertTrue(geocode_util.mapbox_available(DEAD_TOKEN))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertFalse(geocode_util.note_mapbox_status(401))
        self.assertFalse(geocode_util.mapbox_available(DEAD_TOKEN))
        self.assertFalse(geocode_util.mapbox_available(None))


class CityFallbackTests(GeocodingTestCase):
    def test_city_only_labels_resolve_offline_as_approximate(self) -> None:
        expected_lng = {
            "O'Fallon, IL": -89.92,
            "O'Fallon, MO": -90.72,
            "O Fallon, MO": -90.72,
            "Lake St Louis, MO": -90.79,
            "Scott AFB, IL": -89.85,
            "East Saint Louis, IL": -90.13,
            "Saint Charles, MO": -90.52,
            "Earth City, MO": -90.47,
            "Greater St. Louis": -90.20,
            "St. Louis, MO, USA": -90.20,
        }
        for label, lng in expected_lng.items():
            with self.subTest(label=label):
                result, _ = self.locate(label)
                self.assertIsNotNone(result)
                self.assertEqual(result.precision, "approximate")
                self.assertEqual(result.source, "gazetteer")
                self.assertAlmostEqual(result.coords[0], lng, delta=0.01)
        self.assertEqual(self.http.calls, [])

    def test_unknown_place_uses_arcgis_and_stays_approximate(self) -> None:
        self.http.arcgis = arcgis_candidates(
            ("POI", "MO", -90.10, 38.60, 100),  # a business that merely shares the name
            ("Locality", "IL", -89.90, 38.70, 100),  # same name across the river
            ("Locality", "MO", -90.467147, 38.768604, 100),
        )
        result, _ = self.locate("Riverport, MO", DEAD_TOKEN)
        self.assertEqual(result, geocode_util.GeocodeResult([-90.467147, 38.768604], "approximate", "arcgis"))
        self.assertEqual(self.http.count("census"), 0)
        params = self.http.calls[-1][2]
        self.assertEqual(params["searchExtent"], geocode_util.ST_LOUIS_BBOX)
        self.assertNotIn("token", params)

        again, _ = self.locate("Riverport, MO", DEAD_TOKEN)
        self.assertEqual(again, result)
        self.assertEqual(self.http.count("arcgis"), 1)

    def test_labels_outside_missouri_and_illinois_are_not_guessed(self) -> None:
        self.http.arcgis = arcgis_candidates(("Locality", "IL", -90.21, 38.44, 100))
        for label in ("Columbia, SC", "Dallas, TX", "Columbia", "Missouri", "USA"):
            with self.subTest(label=label):
                result, _ = self.locate(label)
                self.assertIsNone(result)
        self.assertEqual(self.http.calls, [])

    def test_gazetteer_stays_inside_its_documented_radius(self) -> None:
        lng0, lat0 = geocode_util.ST_LOUIS_CENTER
        for (key, state), (lng, lat) in geocode_util._GAZETTEER.items():
            d_lat = math.radians(lat - lat0)
            d_lng = math.radians(lng - lng0)
            a = math.sin(d_lat / 2) ** 2 + math.cos(math.radians(lat0)) * math.cos(math.radians(lat)) * math.sin(d_lng / 2) ** 2
            miles = 6_371_008.8 * 2 * math.asin(math.sqrt(a)) / 1609.344
            self.assertLessEqual(miles, 60.5, f"{key} {state}")
        self.assertGreater(len(geocode_util._GAZETTEER), 300)


class StreetAddressTests(GeocodingTestCase):
    def test_street_address_goes_to_census(self) -> None:
        self.http.census = census_match(*CITY_HALL_COORDS)
        result, _ = self.locate(CITY_HALL)
        self.assertEqual(result, geocode_util.GeocodeResult(CITY_HALL_COORDS, "address", "census"))
        self.assertEqual([name for name, _, _ in self.http.calls], ["census"])
        self.assertEqual(self.http.calls[0][2]["address"], CITY_HALL)

    def test_census_miss_tries_arcgis_then_the_city(self) -> None:
        self.http.arcgis = arcgis_candidates(("PointAddress", "MO", -90.2001, 38.6272, 99.5))
        result, _ = self.locate("1 Unmatched Plaza, St. Louis, MO")
        self.assertEqual((result.source, result.precision), ("arcgis", "address"))

        self.http.arcgis = arcgis_candidates()
        result, _ = self.locate("2 Unmatched Plaza, Kirkwood, MO")
        self.assertEqual((result.source, result.precision), ("gazetteer", "approximate"))
        self.assertEqual(self.http.count("census"), 2)
        self.assertEqual(self.http.count("arcgis"), 2)

    def test_trailing_country_is_dropped_but_us_highways_survive(self) -> None:
        self.assertEqual(geocode_util.normalize_address("Belleville, IL, US"), "Belleville, IL")
        self.assertEqual(
            geocode_util.normalize_address("4400 N US Highway 67, Florissant, MO, USA"),
            "4400 N US Highway 67, Florissant, MO",
        )


class TotalFailureTests(GeocodingTestCase):
    def test_total_failure_returns_none_without_raising(self) -> None:
        self.http.mapbox = requests.ConnectionError("https://api.mapbox.com/?access_token=" + DEAD_TOKEN)
        self.http.census = requests.Timeout("census timed out")
        self.http.arcgis = FakeResponse(503, {})
        logs = ""
        for address in ("Riverport, MO", "9 Nowhere Rd, Riverport, MO", "", "   "):
            result, output = self.locate(address, DEAD_TOKEN)
            logs += output
            self.assertIsNone(result, address)
        self.assertNotIn(DEAD_TOKEN, logs)
        self.assertIsNone(geocode_util.geocode("Riverport, MO", DEAD_TOKEN))

    def test_unexpected_payloads_return_none(self) -> None:
        self.http.census = FakeResponse(200, ["not", "an", "object"])
        self.http.arcgis = FakeResponse(200, {"error": {"code": 498, "message": "Invalid token"}})
        street, _ = self.locate("9 Nowhere Rd, Riverport, MO")
        place, _ = self.locate("Riverport, MO")
        self.assertIsNone(street)
        self.assertIsNone(place)

    def test_provider_that_keeps_failing_is_switched_off(self) -> None:
        self.http.arcgis = requests.ConnectionError("down")
        logs = ""
        for index in range(12):
            result, output = self.locate(f"Unknown Place {index}, MO")
            logs += output
            self.assertIsNone(result)
        self.assertEqual(self.http.count("arcgis"), geocode_util._MAX_CONSECUTIVE_FAILURES)
        self.assertEqual(logs.count("ArcGIS geocoder is disabled"), 1)


@unittest.skipIf(harvest_jobs is None, "harvest dependencies (pandas, jobspy, supabase) are not installed")
class HarvestIntegrationTests(GeocodingTestCase):
    def test_constants_match_the_harvester(self) -> None:
        self.assertEqual(geocode_util.ST_LOUIS_CENTER, harvest_jobs.LAUNCH_CENTER)

    def test_geocode_address_survives_a_dead_token(self) -> None:
        with mock.patch.object(harvest_jobs, "MAPBOX_TOKEN", DEAD_TOKEN), contextlib.redirect_stdout(io.StringIO()):
            fenton = harvest_jobs.geocode_address("Fenton, MO")
            ofallon = harvest_jobs.geocode_address("O'Fallon, IL")
            nowhere = harvest_jobs.geocode_address("Riverport, MO")
        self.assertTrue(harvest_jobs._within_launch_radius(fenton))
        self.assertTrue(harvest_jobs._within_launch_radius(ofallon))
        self.assertIsNone(nowhere)
        self.assertEqual(self.http.count("mapbox"), 1)

    def test_harvest_upserts_approximate_rows_with_a_dead_token(self) -> None:
        rows = [
            {"site": "indeed", "company": "Acme Cleaning", "title": "Custodian", "location": "O'Fallon, IL"},
            {"site": "indeed", "company": "Acme Cleaning", "title": "Janitor", "location": "Lake St Louis, MO"},
            {"site": "indeed", "company": "Gateway Guard", "title": "Officer", "location": CITY_HALL},
            # 59 miles out: resolves offline, then the 50-mile launch radius drops it.
            {"site": "indeed", "company": "Far Co", "title": "Clerk", "location": "Scottville, IL"},
            {"site": "indeed", "company": "Lost Co", "title": "Clerk", "location": "Riverport, MO"},
        ]

        def fake_scrape_jobs(**kwargs: object) -> "pd.DataFrame":
            frame = pd.DataFrame(rows)
            frame.attrs = {"errors": {
                "glassdoor": "response status code 403 (blocked: use a proxy)",
                "linkedin": "response status code 429 (blocked: use a proxy)",
            }}
            return frame

        tables: dict[str, mock.MagicMock] = defaultdict(mock.MagicMock)
        client = mock.MagicMock()
        client.table.side_effect = lambda name: tables[name]
        resolver = types.ModuleType("resolve_employer_buildings")
        resolver.resolve_all_active_jobs = mock.MagicMock()
        self.http.census = census_match(*CITY_HALL_COORDS)

        output = io.StringIO()
        with (
            mock.patch.object(harvest_jobs, "MAPBOX_TOKEN", DEAD_TOKEN),
            mock.patch.object(harvest_jobs, "scrape_jobs", fake_scrape_jobs),
            mock.patch.object(harvest_jobs, "_get_supabase", lambda: client),
            mock.patch.object(harvest_jobs, "SEARCH_CATEGORIES", (("Cleaning", "cleaning"), ("Security", "security"))),
            mock.patch.dict(sys.modules, {"resolve_employer_buildings": resolver}),
            contextlib.redirect_stdout(output),
        ):
            uploaded = harvest_jobs.harvest_and_upload()
        logs = output.getvalue()

        self.assertEqual(uploaded, 3)
        self.assertEqual(self.http.count("mapbox"), 1)
        batch = tables["jobs"].upsert.call_args_list[0].args[0]
        self.assertEqual(
            sorted(job["location_label"] for job in batch),
            sorted(["O'Fallon, IL", "Lake St Louis, MO", CITY_HALL]),
        )
        self.assertEqual({job["location_precision"] for job in batch}, {"approximate"})
        self.assertTrue(all(harvest_jobs._within_launch_radius(job["coords"]) for job in batch))
        resolver.resolve_all_active_jobs.assert_called_once_with(client)

        self.assertEqual(logs.count("Mapbox is disabled for the rest of this run"), 1)
        self.assertIn("glassdoor: 0 rows; 2 of 2 searches failed (blocked, HTTP 403 x2)", logs)
        self.assertIn("linkedin: 0 rows; 2 of 2 searches failed (blocked, HTTP 429 x2)", logs)
        self.assertIn("indeed: 10 rows", logs)
        self.assertIn("Geocoding summary: 4 distinct locations resolved (census 1, gazetteer 3); 1 unresolved.", logs)
        self.assertNotIn(DEAD_TOKEN, logs)


if __name__ == "__main__":
    unittest.main()
