"""Offline oracle. Standard-library JSON, string and configparser semantics are executed by CPython."""

import configparser
import io
import json
import math
import re
import sys
from datetime import datetime

NOW = 2_000_000_000

def represent(value):
    if isinstance(value, float) and not math.isfinite(value):
        return ["non-finite", "NaN" if math.isnan(value) else "Infinity" if value > 0 else "-Infinity"]
    if isinstance(value, list):
        return ["array", [represent(item) for item in value]]
    if isinstance(value, dict):
        return ["object", sorted((name, represent(item)) for name, item in value.items())]
    return ["scalar", value]

def select(account, allowed):
    # google-auth 2.63.1 _default.py:_get_external_account_credentials;
    # identity_pool.py:_validate_single_source, _validate_file_or_url_config and _validate_certificate_config;
    # pluggable.py:__init__ and _validate_running_mode.
    if account.get("type") != "external_account" or account.get("subject_token_type") == "urn:ietf:params:aws:token-type:aws4_request":
        return None
    source = account.get("credential_source")
    if not isinstance(source, dict):
        return None
    executable = source.get("executable")
    if executable is not None:
        if not allowed or not executable or not executable.get("command"):
            return None
        for key, lo, hi in [("timeout_millis", 5000, 120000), ("interactive_timeout_millis", 30000, 1800000)]:
            timeout = executable.get(key)
            if timeout and (timeout < lo or timeout > hi):
                return None
        path = executable.get("output_file")
        return {"kind": "executable", "path": path} if isinstance(path, str) and path and "\x00" not in path else None

    file, url, cert = (source.get(name) for name in ("file", "url", "certificate"))
    if "environment_id" in source or sum(x is not None for x in (file, url, cert)) != 1:
        return None
    if cert is not None:
        location = cert.get("certificate_config_location")
        use_default = cert.get("use_default_certificate_config")
        if bool(location) == bool(use_default):
            return None
        if location:
            return {"kind": "certificate", "path": location} if isinstance(location, str) and "\x00" not in location else None
        return {"kind": "certificate"}
    fmt = source.get("format", {})
    kind = fmt.get("type") or "text"
    if kind not in ("text", "json") or kind == "json" and fmt.get("subject_token_field_name") is None:
        return None
    if isinstance(file, str) and file and "\x00" not in file:
        if kind == "text":
            return {"kind": "text", "path": file}
        key = fmt["subject_token_field_name"]
        result = {"kind": "json", "path": file, "field": key}
        if isinstance(key, int) and abs(key) < 2**53:
            result["index"] = int(key)
        return result
    if isinstance(url, str) and url and isinstance(source.get("headers"), dict):
        return {"kind": "url", "headers": source["headers"]}
    return None

def cache(response):
    # google-auth 2.63.1 pluggable.py:_validate_response_schema, _parse_subject_token and retrieve_subject_token.
    if response["version"] > 1 or not response["success"] or response["expiration_time"] < NOW:
        return None
    kind = response["token_type"]
    prefix = "urn:ietf:params:oauth:token-type:"
    if kind in (prefix + "jwt", prefix + "id_token"):
        return "id_token"
    if kind == prefix + "saml2":
        return "saml_response"
    return None

WORKFORCE_POOL = re.compile(r"//iam\.googleapis\.com/locations/[^/]+/workforcePools/")
AWS = "urn:ietf:params:aws:token-type:aws4_request"

def authorized_user(info):
    # google-auth 2.63.1 oauth2/credentials.py:from_authorized_user_info.
    if {"refresh_token", "client_id", "client_secret"}.difference(info.keys()):
        raise ValueError
    expiry = info.get("expiry")
    if expiry:
        datetime.strptime(expiry.rstrip("Z").split(".")[0], "%Y-%m-%dT%H:%M:%S")

def external_account(info):
    # external_account.py:__init__ through from_info; _default.py's dispatch; identity_pool.py and pluggable.py __init__.
    "https://cloudresourcemanager.{universe_domain}/".replace("{universe_domain}", info.get("universe_domain", "googleapis.com"))
    if WORKFORCE_POOL.match(info.get("audience") or "") is None and info.get("workforce_pool_user_project"):
        raise ValueError
    if info.get("subject_token_type") == AWS:
        return
    source = info.get("credential_source")
    if source is not None and source.get("executable") is not None:
        executable = source.get("executable")
        if not executable or not executable.get("command"):
            raise ValueError
        for key, lo, hi in [("timeout_millis", 5000, 120000), ("interactive_timeout_millis", 30000, 1800000)]:
            timeout = executable.get(key)
            if timeout and (timeout < lo or timeout > hi):
                raise ValueError
        return
    supplier = info.get("subject_token_supplier")
    if (source is None) == (supplier is None):
        raise ValueError
    if supplier is not None:
        return
    file, url, cert = (source.get(name) for name in ("file", "url", "certificate"))
    if "environment_id" in source or sum(x is not None for x in (file, url, cert)) != 1:
        raise ValueError
    if cert:
        if bool(cert.get("certificate_config_location")) == bool(cert.get("use_default_certificate_config")):
            raise ValueError
        return
    fmt = source.get("format", {})
    kind = fmt.get("type") or "text"
    if kind not in ["text", "json"] or kind == "json" and fmt.get("subject_token_field_name") is None:
        raise ValueError
    if not file and not url:
        raise AttributeError  # the certificate supplier, whose trust chain path was never set

def constructed(info):
    kind = info.get("type")
    if kind == "authorized_user":
        authorized_user(info)
    elif kind == "external_account":
        external_account(info)
    elif kind == "impersonated_service_account":
        # impersonated_credentials.py:from_impersonated_service_account_info builds the source, then reads the URL.
        source = info.get("source_credentials")
        if source.get("type") == "authorized_user":
            authorized_user(source)
        url = info.get("service_account_impersonation_url")
        start, end = url.rfind("/"), url.find(":generateAccessToken")
        if start == -1 or end == -1 or start > end:
            raise ValueError
    return True

def compare(case):
    kind, text, *extra = case
    if kind == "constructor":
        try:
            return constructed(json.loads(text))
        except (ValueError, AttributeError, KeyError, TypeError):
            return False
    if kind == "str":
        parsed = json.loads(text)
        value = parsed[0] if isinstance(parsed, list) else parsed["v"]
        return None if value is None else str(value)
    try:
        if kind == "string":
            return [text.isspace(), text.strip(), text.splitlines()]
        if kind == "json":
            return represent(json.loads(text))
        if kind == "properties":
            parser = configparser.RawConfigParser()
            parser.read_file(io.StringIO(text, newline=None))
            return [parser.get(section, key, fallback=None) for section, key in extra[0]]
        if kind == "account":
            result = select(json.loads(text), *extra)
            return None if result is None else represent(result)
        return cache(json.loads(text))
    except (configparser.Error, ValueError, AttributeError, KeyError, TypeError):
        return None

with open(sys.argv[1], encoding="utf-8") as manifest:
    print(json.dumps([compare(case) for case in json.load(manifest)]))
