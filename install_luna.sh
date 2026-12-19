#!/bin/sh
set -f

usage() {
  cat <<'EOF'
Usage:
  ./install_luna.sh --controller [--check]
  ./install_luna.sh --toolbox-client [--check]
  ./install_luna.sh --status
  ./install_luna.sh --rollback
  ./install_luna.sh --help

The profile command prepares, activates and verifies the committed local TEST
Ops source. --check performs read-only readiness checks and does not install.
EOF
}

if [ "$#" -eq 1 ] && [ "$1" = "--help" ]; then
  usage
  exit 0
fi

script_dir=$(CDPATH= cd -P "$(dirname "$0")" 2>/dev/null && pwd -P) || {
  echo "Unable to resolve the TEST Ops installer directory" >&2
  exit 2
}

profile=
action=
check_only=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --controller)
      [ -z "$profile" ] || { echo "Select exactly one profile" >&2; exit 2; }
      profile=full-controller
      ;;
    --toolbox-client)
      [ -z "$profile" ] || { echo "Select exactly one profile" >&2; exit 2; }
      profile=toolbox-client
      ;;
    --check)
      [ "$check_only" = false ] || { echo "--check may be supplied only once" >&2; exit 2; }
      check_only=true
      ;;
    --status|--rollback)
      [ -z "$action" ] || { echo "Select only one action" >&2; exit 2; }
      action=$1
      ;;
    *)
      echo "Unknown or incomplete installer option." >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

if [ -n "$action" ]; then
  [ -z "$profile" ] && [ "$check_only" = false ] || {
    echo "--status and --rollback cannot be combined with a profile or --check" >&2
    exit 2
  }
else
  [ -n "$profile" ] || { echo "Select --controller or --toolbox-client" >&2; usage >&2; exit 2; }
fi

python=$(command -v python3.14) || {
  echo "Install reviewed CPython 3.14 and make python3.14 available on PATH" >&2
  exit 1
}

case "$action" in
  --status) exec "$python" -E -s -B "$script_dir/local/overnight_development/install_luna.py" status ;;
  --rollback) exec "$python" -E -s -B "$script_dir/local/overnight_development/install_luna.py" rollback ;;
  *) ;;
esac

if [ "$check_only" = true ]; then
  exec "$python" -E -s -B "$script_dir/local/overnight_development/install_luna.py" workflow \
    --source "$script_dir" --profile "$profile" --check
fi
exec "$python" -E -s -B "$script_dir/local/overnight_development/install_luna.py" workflow \
  --source "$script_dir" --profile "$profile"
