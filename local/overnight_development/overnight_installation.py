"""Installed profile identity; a client install never inherits executor authority."""
import json
import os
from pathlib import Path
import stat

from overnight_policy import PolicyError, validate_test_owner


def profile_for(source_file):
    marker = Path(source_file).resolve().with_name("luna-installation.json")
    if not marker.exists():
        return "full-controller"
    info = marker.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_uid != os.getuid():
        raise PolicyError("Installed Luna profile marker is not private")
    try:
        value = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise PolicyError("Installed Luna profile marker is invalid") from None
    if value.get("schema") != "uk-aq-luna-installation.v1" or value.get("profile") not in ("full-controller", "toolbox-client"):
        raise PolicyError("Installed Luna profile is unsupported")
    return value["profile"]


def local_repository_config(operator, source_file):
    """Select the installed profile's existing local TEST repository identity."""
    config = ({"test_owner": "TEST-uk-aq", "docs_repo": "uk-aq-system-docs"}
              if profile_for(source_file) == "toolbox-client" else operator.controller_config())
    validate_test_owner(config["test_owner"])
    return config
