#!/bin/sh
# Standard mode's root-level proof, in the dedicated Linux VM (docs/standard-mode-design.md; decision log §62 ruling 2):
# builds a release, installs it with --standard through sudo, and checks, failing on the first that does not hold:
# - the Sentinel runs as the hidden account _aas, from a root-owned program folder, under a root-owned mode record;
# - its sockets are reachable by the aas group alone, and its keys, machine database and project databases (which
#   hold the audit log) by nobody else: the human's account is refused each one;
# - the agent host runs as the human; aas init and aas status work through the group's sockets;
# - the project folder holds aas.yaml and the library file only;
# - the service runs several nodes, each reachable by the agent host; killing the leader hands over to another, and the
#   service starts the killed node again (Phase 9);
# - uninstalling removes the services and the record, and leaves the state.
set -eu
MACHINE="${AAS_LINUX_MACHINE:-aas-linux}"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
orb -m "$MACHINE" sh -c "
  set -eu
  rsync -a --delete --exclude node_modules --exclude target --exclude dist --exclude coverage --exclude .git '$SRC/' \"\$HOME/aas/\"
  cd \"\$HOME/aas\"
  export PATH=\"\$HOME/.cargo/bin:\$PATH\"
  pnpm install --frozen-lockfile >/dev/null
  pnpm -r build >/dev/null
  cargo build --release --locked -p sandbox-helper >/dev/null 2>&1
  U=\$(id -un)
  W=\$(mktemp -d /tmp/aas-standard-XXXX)
  chmod 755 \"\$W\"
  trap 'sudo -n pkill -u \"\$U\" -f '[a]gent-host-bin.js' || true' EXIT
  ok() { printf 'ok   %s\n' \"\$1\"; }
  no() { printf 'FAIL %s\n' \"\$1\"; exit 1; }
  ssh-keygen -q -t ed25519 -N '' -f \"\$W/key\"
  node scripts/release.mjs 0.0.0 \"\$W/out\" --key \"\$W/key\" --helper target/release/sandbox-helper --development >/dev/null
  # A small Laya bundle (the tests' tiny model) listed in the signed checksums, so --laya is checked as root too.
  node -e \"import('./scripts/release.mjs').then(async (r) => { const { createHash } = await import('node:crypto'); const { readFileSync } = await import('node:fs'); const tiny = 'packages/decisions/test/fixtures/tiny'; const h = Object.fromEntries(r.LAYA_FILES.map((f) => [f, createHash('sha256').update(readFileSync(tiny + '/' + f)).digest('hex')])); process.stdout.write(r.writeBundle(tiny, process.argv[1], h)); })\" \"\$W/out/aas-laya-round1.tar\" > \"\$W/bundle.sha\"
  printf '%s  aas-laya-round1.tar\\n' \"\$(cat \"\$W/bundle.sha\")\" >> \"\$W/out/SHA256SUMS\"
  sort -k2 \"\$W/out/SHA256SUMS\" -o \"\$W/out/SHA256SUMS\"
  rm \"\$W/out/SHA256SUMS.sig\"
  SSH_AUTH_SOCK= ssh-keygen -q -Y sign -n aas-release -f \"\$W/key\" \"\$W/out/SHA256SUMS\" 2>/dev/null
  cd \"\$W/out\"
  sudo -n sh install.sh aas-0.0.0-linux-arm64.tar.gz SHA256SUMS SHA256SUMS.sig --laya aas-laya-round1.tar --standard >/dev/null
  [ \"\$(sudo -n stat -c '%U %a' /var/lib/aas/models/round1)\" = '_aas 755' ] && ok 'Laya is installed in the system models folder, the Sentinel account'\''s' || no 'Laya in the system models folder'
  [ \"\$(sudo -n stat -c '%U' /var/lib/aas/models/round1/laya.onnx)\" = _aas ] && [ -z \"\$(sudo -n find /var/lib/aas/models -perm -o+w)\" ] && ok 'its files are the Sentinel account'\''s, writable by no one else' || no 'its files'
  sudo -n systemctl restart aas-sentinel.service
  sleep 3
  [ \"\$(systemctl is-active aas-sentinel.service)\" = active ] && ok 'the Sentinel service is running' || no 'the Sentinel service is running'
  [ \"\$(ps -o user= -p \"\$(systemctl show -p MainPID --value aas-sentinel.service)\")\" = _aas ] && ok 'it runs as _aas' || no 'it runs as _aas'
  [ \"\$(getent passwd _aas | cut -d: -f7)\" = /usr/sbin/nologin ] && ok 'nobody can log in as _aas' || no 'nobody can log in as _aas'
  [ \"\$(stat -c '%U %a' /etc/aas/mode)\" = 'root 644' ] && ok 'the mode record is root-owned' || no 'the mode record is root-owned'
  [ \"\$(stat -c '%U' /opt/aas/current/bin/aas-sentinel)\" = root ] && ok 'the programs are root-owned' || no 'the programs are root-owned'
  [ \"\$(stat -c '%U %G %a' /run/aas)\" = '_aas aas 750' ] && ok 'the run folder is the aas group'\''s alone' || no 'the run folder'
  [ \"\$(stat -c '%U %G %a' /run/aas/host.sock)\" = '_aas aas 660' ] && ok 'host.sock is the aas group'\''s alone' || no 'host.sock'
  [ \"\$(stat -c '%U %a' /var/lib/aas)\" = '_aas 700' ] && ok 'the state folder is _aas'\''s alone' || no 'the state folder'
  sudo -n -u \"\$U\" -g aas setsid sh -c \"/opt/aas/current/bin/aas-agent-host >\$W/agent.log 2>&1\" </dev/null >/dev/null 2>&1 &
  sleep 3
  [ \"\$(ps -o user= -C node -o args= | grep agent-host-bin | awk '{print \$1}' | sort -u)\" = \"\$U\" ] && ok \"the agent host runs as \$U\" || no 'the agent host runs as the human'
  mkdir \"\$W/novel\"
  sudo -n -u \"\$U\" -g aas /opt/aas/current/bin/aas init --name novel --commit-library no --dir \"\$W/novel\" | grep -q 'The Sentinel serves this project' && ok 'aas init registers the project' || no 'aas init registers the project'
  sleep 2
  sudo -n -u \"\$U\" -g aas /opt/aas/current/bin/aas status --dir \"\$W/novel\" | grep -q 'The Sentinel is running' && ok 'aas status reaches it through the group'\''s socket' || no 'aas status'
  [ \"\$(sudo -n sh -c 'ls /var/lib/aas/keys/sentinel-*.key | wc -l')\" -eq 6 ] && ok 'the Sentinel holds a key for each of its six purposes' || no 'six keys'
  for f in /var/lib/aas/keys/sentinel-contract.key /var/lib/aas/keys/sentinel-token.key /var/lib/aas/keys/sentinel-audit.key /var/lib/aas/keys/sentinel-decision.key /var/lib/aas/keys/sentinel-interface.key /var/lib/aas/keys/sentinel-library.key /var/lib/aas/machine.db; do
    if cat \"\$f\" >/dev/null 2>&1; then no \"\$U is refused \$f\"; else ok \"\$U is refused \$f\"; fi
  done
  N=\$(pgrep -u _aas -f 'bin.js --node' | wc -l)
  [ \"\$N\" -ge 2 ] && ok \"the service runs \$N nodes\" || no 'the service runs several nodes'
  [ \"\$(sudo -n sh -c 'ls /run/aas/agents/*.sock | wc -l')\" -eq \"\$N\" ] && ok 'every node has an agents socket for the agent host' || no 'every node has an agents socket'
  leader() { sudo -n -u \"\$U\" -g aas /opt/aas/current/bin/aas status --json --dir \"\$W/novel\" | sed -n 's/.*\"node\":\"\\([^\"]*\\)\".*/\\1/p'; }
  BEFORE=\$(leader)
  # host.sock is bound under a private name in the run folder and renamed into place: the leader holds that name.
  sudo -n kill -9 \"\$(sudo -n ss -xlpn | grep -E '/run/aas/\\.t-[0-9a-f]{6} ' | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)\"
  sleep 8
  AFTER=\$(leader)
  [ -n \"\$AFTER\" ] && [ \"\$AFTER\" != \"\$BEFORE\" ] && ok 'another node leads when the leader is killed' || no \"another node leads when the leader is killed (\$BEFORE, then \$AFTER)\"
  [ \"\$(pgrep -u _aas -f 'bin.js --node' | wc -l)\" -eq \"\$N\" ] && ok 'the service starts the killed node again' || no 'the service starts the killed node again'
  [ \"\$(ls -A \"\$W/novel\" | tr '\n' ' ')\" = 'aas.yaml novel.library.yaml ' ] && ok 'the project folder holds aas.yaml and the library file only' || no 'the project folder'
  if ls /var/lib/aas/projects >/dev/null 2>&1; then no \"\$U is refused the project databases\"; else ok \"\$U is refused the project databases (and their audit log)\"; fi
  sudo -n sh -c 'ls /var/lib/aas/projects/*/state.db >/dev/null' && ok 'the project database is in the Sentinel'\''s folder' || no 'the project database'
  sudo -n sh install.sh --uninstall --standard --prefix /opt/aas >/dev/null
  [ ! -e /etc/aas/mode ] && [ ! -e /etc/systemd/system/aas-sentinel.service ] && ok 'uninstall removes the record and the service' || no 'uninstall'
  sudo -n test -f /var/lib/aas/machine.db && ok 'uninstall leaves the state' || no 'uninstall leaves the state'
  sudo -n rm -rf /var/lib/aas
  rm -rf \"\$W\"
"
