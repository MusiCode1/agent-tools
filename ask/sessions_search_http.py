"""HTTP transport and client configuration for sessions search."""
import http.client
import json
import os
from pathlib import Path
import re
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

QUERY_TIMEOUT = 15
UNAVAILABLE = "sessions search server unavailable"
TIMED_OUT = "sessions search query timed out"
UNAUTHORIZED = "sessions search authentication failed"
INVALID_RESPONSE = "invalid sessions search HTTP response"


class SessionsError(Exception):
    def __init__(self, message, status=502):
        super().__init__(message)
        self.status = status


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def endpoint(env, path, *, libsql=False):
    try:
        parts = urlsplit(os.environ.get(env, ""))
        scheme = "https" if libsql and parts.scheme == "libsql" else parts.scheme
        if (scheme not in ("http", "https") or not parts.hostname
                or parts.username is not None or parts.password is not None
                or parts.query or parts.fragment or parts.port == 0
                or any(c.isspace() for c in parts.netloc + parts.path)):
            raise ValueError
        return urlunsplit((scheme, parts.netloc, parts.path.rstrip("/") + path, "", ""))
    except ValueError:
        raise SessionsError(f"{env} must be a base HTTP URL without credentials, query, or fragment") from None


def token_header():
    path = os.environ.get("SESSIONS_DB_AUTH_TOKEN_FILE")
    token = os.environ.get("SESSIONS_DB_AUTH_TOKEN", "")
    if path:
        try:
            token = Path(path).read_text(encoding="utf-8").strip()
        except (OSError, UnicodeError):
            raise SessionsError("cannot read SESSIONS_DB_AUTH_TOKEN_FILE", 401) from None
        if not token:
            raise SessionsError("SESSIONS_DB_AUTH_TOKEN_FILE is empty", 401)
    if not token:
        raise SessionsError("sessions search authentication token missing", 401)
    if not re.fullmatch(r"[a-zA-Z0-9._~+/-]+=*", token):
        raise SessionsError(UNAUTHORIZED, 401)
    return "Bearer " + token


def post(url, body, headers, timeout):
    request = Request(url, json.dumps(body).encode(), method="POST",
                      headers={"Content-Type": "application/json", **headers})
    # Both endpoints are private. Ignore ambient proxy settings for JWT requests.
    opener = build_opener(ProxyHandler({}), NoRedirect)
    try:
        with opener.open(request, timeout=timeout) as response:
            return json.load(response)
    except HTTPError:
        raise
    except URLError:
        # urllib wraps connection failures, including a connect TimeoutError.
        raise SessionsError(UNAVAILABLE, 503) from None
    except TimeoutError:
        # A timeout while waiting for the response passes through directly.
        raise SessionsError(TIMED_OUT, 504) from None
    except (OSError, http.client.HTTPException):
        raise SessionsError(UNAVAILABLE, 503) from None
    except (ValueError, RecursionError):
        raise SessionsError(INVALID_RESPONSE) from None


def sessions_request(path, **body):
    url = endpoint("SESSIONS_SEARCH_URL", path)
    try:
        data = post(url, body, {"Authorization": token_header()}, QUERY_TIMEOUT + 2)
    except HTTPError as exc:
        with exc:
            try:
                result = json.loads(exc.read(65536))
                message = result["error"]
                if not isinstance(message, str) or not message:
                    raise ValueError
            except (KeyError, TypeError, ValueError, OSError, http.client.HTTPException):
                message = {401: UNAUTHORIZED, 403: UNAUTHORIZED, 503: UNAVAILABLE,
                           504: TIMED_OUT}.get(exc.code, INVALID_RESPONSE)
        raise SessionsError(message, exc.code) from None
    if not isinstance(data, dict):
        raise SessionsError(INVALID_RESPONSE)
    return data
