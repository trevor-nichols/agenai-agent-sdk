"""Offline reference for the Google and gcloud credential-file reader boundaries."""

import configparser
import json
import sys
from collections import namedtuple
from pathlib import Path


class RefreshError(Exception):
    pass


TokenContent = namedtuple("TokenContent", "content location")


def subject(path, format_type, field_name):
    # Archived google-auth 2.63.1 identity_pool.py:106–110 and 236–256.
    with open(path, "r", encoding="utf-8") as file_obj:
        token_content = TokenContent(file_obj.read(), path)
    if format_type == "text":
        token = token_content.content
    else:
        try:
            response_data = json.loads(token_content.content)
            token = response_data[field_name]
        except (KeyError, ValueError) as error:
            raise RefreshError from error
    if not token:
        raise RefreshError
    return token


def read_case(case):
    path = case["path"]
    try:
        if case["format"] == "properties":
            parser = configparser.RawConfigParser()
            with open(path, "r", encoding="utf-8") as file_obj:
                parser.read_file(file_obj)
            return parser.get("proxy", "password", fallback=None) or None
        return subject(path, case["format"], case.get("key"))
    except (UnicodeError, RefreshError, TypeError, configparser.Error):
        return None


with Path(sys.argv[1]).open(encoding="utf-8") as manifest:
    print(json.dumps([read_case(case) for case in json.load(manifest)]))
