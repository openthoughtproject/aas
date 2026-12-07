#!/bin/sh
# Runs the full gates on the dedicated OrbStack Linux VM (docs/development.md).
# The VM gets its own copy of the working tree, so macOS and Linux never share node_modules or target/.
set -eu
MACHINE="${AAS_LINUX_MACHINE:-aas-linux}"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
# The private store is read in place through the OrbStack mount, never copied into the VM.
PRIVATE="${AAS_PRIVATE_FIXTURES:-$SRC/../aas-private}"
orb -m "$MACHINE" sh -c "
  set -eu
  mkdir -p \"\$HOME/aas\"
  rsync -a --delete --exclude node_modules --exclude target --exclude dist --exclude coverage --exclude .git '$SRC/' \"\$HOME/aas/\"
  cd \"\$HOME/aas\"
  # Built here from nothing each time: a build left from a source since removed would otherwise pass for current.
  rm -rf packages/*/dist
  export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 PATH=\"\$HOME/.cargo/bin:\$PATH\" AAS_PRIVATE_FIXTURES='$PRIVATE'
  # The real-agent tests run for each agent the VM has installed (docs/development.md).
  OC=\"\${AAS_OPENCODE_LINUX:-\$HOME/aas-spike/opencode/node_modules/opencode-linux-arm64/bin/opencode}\"
  if [ -x \"\$OC\" ]; then export AAS_OPENCODE=\"\$OC\"; fi
  CC=\"\$HOME/agents/node_modules/@anthropic-ai/claude-code/bin/claude.exe\"
  CX=\"\$HOME/agents/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex\"
  if [ -x \"\$CC\" ]; then export AAS_CLAUDE_CODE=\"\$CC\"; fi
  if [ -x \"\$CX\" ]; then export AAS_CODEX=\"\$CX\"; fi
  CU=\"\$HOME/.local/share/cursor-agent/versions/2026.10.22-27dcf5f/cursor-agent\"
  KEY=\"\${AAS_CURSOR_KEY_FILE:-$HOME/.config/aas-test/cursor-key}\"
  # AAS_SKIP_CURSOR=1 leaves Cursor out (its account's usage limit, say).
  if [ -z '${AAS_SKIP_CURSOR:-}' ] && [ -x \"\$CU\" ] && [ -r \"\$KEY\" ]; then export AAS_CURSOR=\"\$CU\" AAS_CURSOR_KEY_FILE=\"\$KEY\"; fi
  pnpm install --frozen-lockfile
  pnpm check
  pnpm rust:check
  pnpm rust:coverage
"
