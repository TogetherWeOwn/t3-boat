"""Model saved direct Android bootstrap and a hypothetical scoped wake verifier."""

from dataclasses import dataclass, replace
import json
import unittest
from unittest.mock import Mock


ORIGIN = "https://t3.example.invalid"
DESCRIPTOR = "/.well-known/t3/environment"
TICKET = "/api/auth/websocket-ticket"
NOW = 10_000


@dataclass(frozen=True)
class Request:
    method: str
    target: str
    origin: str = ORIGIN
    authorization: str = ""
    dpop: str = ""
    user_agent: str = "fixture Android"


@dataclass(frozen=True)
class VerifiedDevice:
    expires_ms: int
    revoked: bool = False


def handle(request, *, now_ms, descriptor_cached, verify=None, wake):
    """Return a local response code or delegate an authorized request to wake().

    The verifier is an injected oracle over public fixtures. It represents
    request-bound, origin-scoped, fresh recognition from a trusted source.
    """
    if request.origin != ORIGIN:
        return 404
    if (request.method, request.target) == ("GET", DESCRIPTOR):
        return 200 if descriptor_cached else 503
    if request.method != "POST" or request.target not in {TICKET, TICKET + "/rpc"}:
        return 404
    scheme, _, credential = request.authorization.partition(" ")
    if not credential or scheme not in {"Bearer", "DPoP"} or (scheme == "DPoP" and not request.dpop):
        return 401
    if verify is None:
        return 503
    try:
        device = verify(request)
    except TimeoutError:
        return 503
    if device is None or device.revoked or device.expires_ms <= now_ms:
        return 401
    return wake()


def fixture_key(request):
    return request.method, request.target, request.origin, request.authorization, request.dpop


DESCRIPTOR_REQUEST = Request("GET", DESCRIPTOR)
BEARER_REQUEST = Request("POST", TICKET + "/rpc", authorization="Bearer public-fixture")
DPOP_REQUEST = Request("POST", TICKET + "/rpc", authorization="DPoP public-fixture",
                       dpop="public-fixture-proof")
DPOP_FALLBACK = replace(DPOP_REQUEST, target=TICKET, dpop="public-fixture-fallback-proof")


class DeviceTests(unittest.TestCase):
    def setUp(self):
        recognized = {
            fixture_key(request): VerifiedDevice(NOW + 1)
            for request in (BEARER_REQUEST, DPOP_REQUEST, DPOP_FALLBACK)
        }
        self.verify = Mock(side_effect=lambda request: recognized.get(fixture_key(request)))
        self.wake = Mock(return_value="wake requested")

    def request(self, request, *, now_ms=NOW, cached=True, with_verifier=True):
        return handle(request, now_ms=now_ms, descriptor_cached=cached,
                      verify=self.verify if with_verifier else None, wake=self.wake)

    def test_paired_and_generic_clients_have_same_first_request(self):
        self.assertEqual(self.request(DESCRIPTOR_REQUEST), 200)
        self.assertEqual(self.request(replace(DESCRIPTOR_REQUEST, user_agent="fixture health")), 200)
        self.assertEqual(self.request(DESCRIPTOR_REQUEST, cached=False), 503)
        self.verify.assert_not_called()
        self.wake.assert_not_called()

    def test_generic_checks_and_forged_hints_do_not_wake(self):
        for request, status in (
            (Request("GET", "/"), 404),
            (Request("HEAD", DESCRIPTOR), 404),
            (Request("GET", "/api/auth/session"), 404),
            (Request("GET", "/_t3/ready"), 404),
            (Request("GET", TICKET + "/rpc"), 404),
            (Request("POST", TICKET + "/rpc"), 401),
            (replace(DPOP_REQUEST, dpop=""), 401),
            (replace(DPOP_REQUEST, target="/oauth/token"), 404),
            (replace(BEARER_REQUEST, target=TICKET + "/rpc?hint=android"), 404),
            (replace(BEARER_REQUEST, origin="https://other.example.invalid"), 404),
        ):
            with self.subTest(method=request.method, target=request.target):
                self.assertEqual(self.request(request), status)
        self.verify.assert_not_called()
        self.wake.assert_not_called()

    def test_unknown_expired_and_revoked_clients_do_not_wake(self):
        unknown = replace(BEARER_REQUEST, authorization="Bearer unknown-fixture")
        wrong_proof = replace(DPOP_REQUEST, dpop="unrecognized-fixture-proof")
        self.assertEqual(self.request(unknown), 401)
        self.assertEqual(self.request(wrong_proof), 401)
        self.assertEqual(self.request(replace(DPOP_REQUEST, target=TICKET)), 401)
        self.assertEqual(self.request(BEARER_REQUEST, now_ms=NOW + 1), 401)
        self.assertEqual(self.request(DPOP_REQUEST, now_ms=NOW + 2), 401)
        self.verify.side_effect = None
        self.verify.return_value = VerifiedDevice(NOW + 1, revoked=True)
        self.assertEqual(self.request(DPOP_REQUEST), 401)
        self.wake.assert_not_called()
        print(json.dumps({"unknown": 401, "expired": 401, "revoked": 401, "wake_calls": 0}),
              flush=True)

    def test_absent_or_unavailable_verifier_fails_closed(self):
        self.assertEqual(self.request(DPOP_REQUEST, with_verifier=False), 503)
        self.verify.assert_not_called()
        self.verify.side_effect = TimeoutError
        self.assertEqual(self.request(BEARER_REQUEST), 503)
        self.wake.assert_not_called()

    def test_recognized_followup_conditionally_requests_wake(self):
        for request in (BEARER_REQUEST, DPOP_REQUEST, DPOP_FALLBACK):
            with self.subTest(scheme=request.authorization.split()[0], target=request.target):
                self.wake.reset_mock()
                self.assertEqual(self.request(DESCRIPTOR_REQUEST), 200)
                self.wake.assert_not_called()
                self.assertEqual(self.request(request), "wake requested")
                self.wake.assert_called_once_with()
                self.verify.assert_called_with(request)
