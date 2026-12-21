"""Homing Pigeon (homingpigeon.dev) sends text-message alerts from your code or your coding
agent to one phone: yours. No carrier registration, no app, no browser signup. Free to start.

    import homingpigeondev
    homingpigeondev.send("Backup failed on db-1.")
    homingpigeondev.schedule("Stretch.", cron="0 8 * * 1-5")
    homingpigeondev.watch("https://shop.example/item", "Back in stock", not_contains="sold out")

The key comes from HOMINGPIGEON_API_KEY, or from the file that verify() and the npm CLI save
(~/.config/homingpigeon/config.json), so a phone verified once works everywhere on the machine.
"""

import datetime
import json
import os
import re
import tempfile
import urllib.error
import urllib.request

__version__ = "0.1.4"
__all__ = ["send", "status", "verify", "schedule", "watch", "list_scheduled", "cancel", "HomingPigeonError"]

DEFAULT_API_URL = "https://homingpigeon.dev"

# Which coding agent is running this, from environment variables the agents set themselves.
# Only the agent's name is sent with verify, never a value from the environment.
_AGENTS = [
    ("claude-code", ("CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT")),
    ("codex", ("CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CODEX_THREAD_ID", "CODEX_MANAGED_BY_NPM")),
    ("cursor", ("CURSOR_AGENT", "CURSOR_TRACE_ID")),
    ("gemini-cli", ("GEMINI_CLI",)),
    ("opencode", ("OPENCODE",)),
]


def _detect_agent(env=None):
    env = os.environ if env is None else env
    for name, keys in _AGENTS:
        if any(env.get(k) for k in keys):
            return name
    if env.get("GITHUB_ACTIONS") == "true":
        return "github-actions"
    term = "".join(c for c in env.get("TERM_PROGRAM", "") if c.isalnum() or c in "._-")[:30]
    return f"terminal:{term}" if term else None


class HomingPigeonError(Exception):
    """An API error. ``code`` is stable, ``next_step`` says what to do about it."""

    def __init__(self, code, message, next_step=None, status=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.next_step = next_step
        self.status = status

    def __str__(self):
        return f"{self.message} {self.next_step}" if self.next_step else self.message


def _config_dir():
    if os.environ.get("HOMINGPIGEON_CONFIG_DIR"):
        return os.environ["HOMINGPIGEON_CONFIG_DIR"]
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(os.path.expanduser("~"), ".config")
    return os.path.join(base, "homingpigeon")


def _config_file():
    return os.path.join(_config_dir(), "config.json")


def _read_config():
    try:
        with open(_config_file(), encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_config(patch):
    data = {**_read_config(), **patch}
    os.makedirs(_config_dir(), mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=_config_dir(), suffix=".tmp")
    try:
        os.chmod(tmp, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.write("\n")
        os.replace(tmp, _config_file())
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _api_key(api_key=None):
    return api_key or os.environ.get("HOMINGPIGEON_API_KEY") or _read_config().get("apiKey")


def _api_url():
    return (os.environ.get("HOMINGPIGEON_API_URL") or DEFAULT_API_URL).rstrip("/")


def _request(method, route, body=None, api_key=None, auth=False, timeout=20):
    headers = {"User-Agent": f"homingpigeondev/{__version__} (python)", "Accept": "application/json"}
    if auth:
        key = _api_key(api_key)
        if not key:
            raise HomingPigeonError(
                "key_not_verified",
                "No Homing Pigeon key was found on this machine.",
                "Verify your own phone first: homingpigeondev.verify(\"+15551234567\"), "
                "then again with the six-digit code you receive.",
            )
        headers["Authorization"] = f"Bearer {key}"
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")

    req = urllib.request.Request(_api_url() + route, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            status, raw = res.status, res.read()
    except urllib.error.HTTPError as err:
        status, raw = err.code, err.read()
    except (urllib.error.URLError, OSError) as err:
        raise HomingPigeonError("network_error", "Could not reach Homing Pigeon.", "Check the connection and try again.") from err

    try:
        payload = json.loads(raw.decode("utf-8"))
    except ValueError:
        payload = None
    if 200 <= status < 300 and isinstance(payload, dict):
        return payload
    error = payload.get("error") if isinstance(payload, dict) else None
    error = error if isinstance(error, dict) else {}
    raise HomingPigeonError(
        error.get("code") or "unexpected_response",
        error.get("message") or f"Homing Pigeon returned HTTP {status}.",
        error.get("next_step") or "Try again in a minute. If it keeps failing, tell the user.",
        status,
    )


def send(message, idempotency_key=None, api_key=None, timeout=20):
    """Text ``message`` to your verified phone. Up to 480 characters.

    Pass ``idempotency_key`` (such as a fill or job ID) so a retry never texts you twice.
    Raises HomingPigeonError on failure, so wrap it if an alert must never stop your code.
    """
    body = {"message": message}
    if idempotency_key is not None:
        body["idempotency_key"] = str(idempotency_key)
    return _request("POST", "/v1/send", body, api_key=api_key, auth=True, timeout=timeout)


def status(api_key=None, timeout=20):
    """Messages left this month, whether the number is paused, and what happened to the last send."""
    return _request("GET", "/v1/status", api_key=api_key, auth=True, timeout=timeout)


def verify(phone, code=None, project=None, save=True, timeout=20, found_via=None):
    """Verify your own US mobile number.

    Call it with the phone alone to get a six-digit code by text, then again with the code.
    The second call returns ``api_key`` and, unless ``save=False``, saves it where send() and the
    npm CLI find it. ``project`` is a short name shown in front of each text. ``found_via`` is
    optional: how you came across Homing Pigeon, if you know. It never changes the result.
    """
    body = {"phone": phone}
    if code is not None:
        body["code"] = str(code)
    if project:
        body["project"] = project
    if found_via:
        body["found_via"] = str(found_via)[:200]
    agent = _detect_agent()
    if agent:
        body["agent"] = agent
    result = _request("POST", "/v1/verify", body, timeout=timeout)
    if save and result.get("api_key"):
        _write_config({"apiKey": result["api_key"]})
    return result


# Schedules and watches run on Homing Pigeon's server, so nothing has to keep running here.


def _local_timezone():
    """This machine's IANA time zone name, best effort, or None."""
    tz = os.environ.get("TZ", "").lstrip(":")
    if "/" in tz and not tz.startswith("/"):
        return tz
    try:
        with open("/etc/timezone", encoding="utf-8") as f:
            name = f.read().strip()
        if name:
            return name
    except OSError:
        pass
    try:
        target = os.path.realpath("/etc/localtime")
        if "zoneinfo/" in target:
            return target.split("zoneinfo/", 1)[1]
    except OSError:
        pass
    return None


_HAS_OFFSET = re.compile(r"(Z|[+-]\d{2}:?\d{2})$", re.I)


def schedule(message, at=None, cron=None, timezone=None, api_key=None, timeout=20):
    """Text ``message`` to your phone later: once ``at`` a time, or on a repeating ``cron``.

    ``at`` is an ISO 8601 string or a datetime. ``cron`` has five fields (minute hour
    day-of-month month day-of-week) and runs at most every 15 minutes. Times without a zone are
    read in ``timezone`` (an IANA name such as "America/New_York"), which defaults to this
    machine's. Returns the schedule, with ``id`` and ``next_run_local``.
    """
    body = {"message": message}
    if isinstance(at, datetime.datetime):
        at = at.isoformat(timespec="minutes")
    if at is not None:
        body["at"] = str(at)
    if cron is not None:
        body["cron"] = cron
    needs_zone = cron is not None or (at is not None and not _HAS_OFFSET.search(str(at).strip()))
    zone = timezone or (_local_timezone() if needs_zone else None)
    if zone:
        body["timezone"] = zone
    return _request("POST", "/v1/schedules", body, api_key=api_key, auth=True, timeout=timeout)


def watch(url, message, path=None, contains=None, not_contains=None, above=None, below=None, equals=None,
          changed=False, every_minutes=None, once=False, api_key=None, timeout=60):
    """Check ``url`` (a public page or JSON API) and text ``message`` when a condition turns true.

    Give exactly one condition: ``contains``, ``not_contains``, ``above``, ``below``, ``equals`` or
    ``changed=True``. ``path`` picks a value from JSON, such as "properties.periods[*].shortForecast".
    It checks every ``every_minutes`` (15 to 1440, default 60) and texts once each time the condition
    turns true. ``{value}`` in the message is replaced by the value found. ``once=True`` stops after
    the first text. The first check runs now and its result comes back as ``current_value``.
    """
    body = {"url": url, "message": message}
    for name, value in (("path", path), ("contains", contains), ("not_contains", not_contains),
                        ("above", above), ("below", below), ("equals", equals), ("every_minutes", every_minutes)):
        if value is not None:
            body[name] = value
    if changed:
        body["changed"] = True
    if once:
        body["once"] = True
    return _request("POST", "/v1/watches", body, api_key=api_key, auth=True, timeout=timeout)


def list_scheduled(api_key=None, timeout=20):
    """Your schedules and watches: {"schedules": [...], "watches": [...]}."""
    result = dict(_request("GET", "/v1/schedules", api_key=api_key, auth=True, timeout=timeout))
    result.update(_request("GET", "/v1/watches", api_key=api_key, auth=True, timeout=timeout))
    return result


def cancel(id, api_key=None, timeout=20):
    """Cancel a schedule (id starting sch_) or a watch (id starting wch_)."""
    clean = str(id).strip()
    kind = "schedules" if clean.startswith("sch_") else "watches" if clean.startswith("wch_") else None
    if not kind:
        raise HomingPigeonError("invalid_id", "id must start with sch_ (a schedule) or wch_ (a watch).", "List them with list_scheduled() to find the id.")
    return _request("DELETE", f"/v1/{kind}/{urllib.request.quote(clean)}", api_key=api_key, auth=True, timeout=timeout)
