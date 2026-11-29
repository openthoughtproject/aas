#!/bin/sh
# Standard mode's root-level proof on macOS (decision log §62 ruling 2): run it yourself, in Terminal, from the repo:
#   scripts/standard-check-mac.sh            (installs, checks, then uninstalls; your Mac is left as it was)
#   scripts/standard-check-mac.sh --keep     (leaves Standard mode installed)
# It asks for your admin password once (sudo). It builds a release with a throwaway key, installs it with --standard,
# and checks, failing on the first that does not hold:
# - the Sentinel runs as the hidden account _aas, from root-owned programs, under a root-owned mode record;
# - its sockets are reachable by the aas group alone; its keys, machine database and project databases (which hold
#   the audit log) are refused to your account;
# - the agent host runs as you; aas init and aas status work through the group's sockets;
# - the service runs several nodes, each reachable by the agent host; killing the leader hands over to another, and the
#   service starts the killed node again (Phase 9);
# - the project folder holds aas.yaml and the library file only.
set -eu
KEEP=0
[ "${1:-}" = --keep ] && KEEP=1
REPO="$(cd "$(dirname "$0")/.." && pwd)"
BASE='/Library/Application Support/AAS'
ME=$(id -un)
W=$(mktemp -d /tmp/aas-standard-XXXX)
chmod 755 "$W"
ok() { printf 'ok   %s\n' "$1"; }
no() { printf 'FAIL %s\n' "$1"; exit 1; }

echo "Building a release (this takes a minute)..."
(cd "$REPO" && pnpm -s build:helper >/dev/null && pnpm -s build >/dev/null)
ssh-keygen -q -t ed25519 -N '' -f "$W/key"
node "$REPO/scripts/release.mjs" 0.0.0 "$W/out" --key "$W/key" --helper "$REPO/target/release/sandbox-helper" --development >/dev/null
ARCHIVE=$(cd "$W/out" && ls aas-0.0.0-darwin-*.tar.gz)

echo "Installing Standard mode (sudo asks for your password)..."
sudo sh "$W/out/install.sh" "$W/out/$ARCHIVE" "$W/out/SHA256SUMS" "$W/out/SHA256SUMS.sig" --standard >/dev/null
sleep 3

PID=$(sudo launchctl print system/org.openthoughtproject.aas.sentinel 2>/dev/null | awk '/^\tpid = / { print $3 }')
[ -n "$PID" ] && ok 'the Sentinel service is running' || no 'the Sentinel service is running'
[ "$(ps -o user= -p "$PID")" = _aas ] && ok 'it runs as _aas' || no 'it runs as _aas'
[ "$(dscl . -read /Users/_aas UserShell | awk '{ print $2 }')" = /usr/bin/false ] && ok 'nobody can log in as _aas' || no 'nobody can log in as _aas'
[ "$(stat -f '%Su %Lp' "$BASE/mode")" = 'root 644' ] && ok 'the mode record is root-owned' || no 'the mode record is root-owned'
[ "$(stat -f '%Su' "$BASE/app/current/bin/aas-sentinel")" = root ] && ok 'the programs are root-owned' || no 'the programs are root-owned'
[ "$(stat -f '%Su %Sg %Lp' "$BASE/run")" = '_aas aas 750' ] && ok "the run folder is the aas group's alone" || no 'the run folder'
[ "$(stat -f '%Su %Sg %Lp' "$BASE/run/host.sock")" = '_aas aas 660' ] && ok "host.sock is the aas group's alone" || no 'host.sock'
[ "$(stat -f '%Su %Lp' "$BASE/state")" = '_aas 700' ] && ok "the state folder is _aas's alone" || no 'the state folder'

# The agent host in your login session, as launchd starts it at every login.
sudo launchctl bootstrap "gui/$(id -u)" /Library/LaunchAgents/org.openthoughtproject.aas.agent-host.plist 2>/dev/null || true
sleep 3
[ "$(ps -axo user=,args= | grep agent-host-bin | grep -v grep | awk '{ print $1 }' | sort -u)" = "$ME" ] && ok "the agent host runs as $ME" || no 'the agent host runs as you'

# Through sudo -u, your account with its new aas membership, as after logging in again.
AAS="$BASE/app/current/bin/aas"
mkdir "$W/novel"
sudo -u "$ME" "$AAS" init --name novel --commit-library no --dir "$W/novel" | grep -q 'The Sentinel serves this project' && ok 'aas init registers the project' || no 'aas init registers the project'
sleep 2
sudo -u "$ME" "$AAS" status --dir "$W/novel" | grep -q 'The Sentinel is running' && ok "aas status reaches it through the group's socket" || no 'aas status'
[ "$(sudo sh -c "ls '$BASE/state/keys/'sentinel-*.key | wc -l" | tr -d ' ')" -eq 6 ] && ok 'the Sentinel holds a key for each of its six purposes' || no 'six keys'
for f in "$BASE/state/keys/sentinel-contract.key" "$BASE/state/keys/sentinel-token.key" "$BASE/state/keys/sentinel-audit.key" "$BASE/state/keys/sentinel-decision.key" "$BASE/state/keys/sentinel-interface.key" "$BASE/state/keys/sentinel-library.key" "$BASE/state/machine.db"; do
  if cat "$f" >/dev/null 2>&1; then no "$ME is refused $f"; else ok "$ME is refused $f"; fi
done
N=$(pgrep -u _aas -f 'bin.js --node' | wc -l | tr -d ' ')
[ "$N" -ge 2 ] && ok "the service runs $N nodes" || no 'the service runs several nodes'
[ "$(sudo sh -c "ls '$BASE/run/agents/'*.sock | wc -l" | tr -d ' ')" -eq "$N" ] && ok 'every node has an agents socket for the agent host' || no 'every node has an agents socket'
leader() { sudo -u "$ME" "$AAS" status --json --dir "$W/novel" | sed -n 's/.*"node":"\([^"]*\)".*/\1/p'; }
BEFORE=$(leader)
# host.sock is bound under a private name in the run folder and renamed into place: the leader holds that name.
sudo kill -9 "$(sudo lsof -U 2>/dev/null | awk '/run\/\.t-[0-9a-f]+/ { print $2; exit }')"
sleep 8
AFTER=$(leader)
[ -n "$AFTER" ] && [ "$AFTER" != "$BEFORE" ] && ok 'another node leads when the leader is killed' || no "another node leads when the leader is killed ($BEFORE, then $AFTER)"
[ "$(pgrep -u _aas -f 'bin.js --node' | wc -l | tr -d ' ')" -eq "$N" ] && ok 'the service starts the killed node again' || no 'the service starts the killed node again'
[ "$(ls -A "$W/novel" | tr '\n' ' ')" = 'aas.yaml novel.library.yaml ' ] && ok 'the project folder holds aas.yaml and the library file only' || no 'the project folder'
if ls "$BASE/state/projects" >/dev/null 2>&1; then no "$ME is refused the project databases"; else ok "$ME is refused the project databases (and their audit log)"; fi

if [ "$KEEP" = 0 ]; then
  sudo launchctl bootout "gui/$(id -u)/org.openthoughtproject.aas.agent-host" 2>/dev/null || true
  sudo sh "$W/out/install.sh" --uninstall --standard --prefix "$BASE/app" >/dev/null
  sudo rm -rf "$BASE/state" "$BASE/run"
  [ ! -e "$BASE/mode" ] && ok 'uninstalled: your Mac is as it was (the _aas account and aas group stay, unused)' || no 'uninstall'
fi
rm -rf "$W"
echo "All checks passed."
