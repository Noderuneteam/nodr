/**
 * Ready-made setups: what gets installed on a machine the first time it starts. Every script here is
 * fixed text. Nothing a renter types ever becomes part of one.
 */

import { gate } from "./gate.js";

/** Node from nodejs.org, checked against its published hash. */
const NODE = `
v=24.24.0
curl -fsSL --retry 5 -o /tmp/node.tar.xz "https://nodejs.org/dist/v$v/node-v$v-linux-x64.tar.xz"
echo "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17  /tmp/node.tar.xz" | sha256sum -c -
tar xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner
rm /tmp/node.tar.xz`;

/** The task board is a file of this site. Another version gets another name, so a machine always finds the one it knows. */
export const BOARD_URL = "https://noderune.com/machine/board-1.mjs";
export const BOARD_HASH = "94d18e180f97f0a7cad95b7561861acda0c60d9a0250196f00e136da0e1558ae";

/** The page for jobs without SSH (gpu-apps.ts). */
export const RUNNER_URL = "https://noderune.com/machine/runner-1.py";
export const RUNNER_HASH = "2711fb01a8adf4aba041efa4cb9cf08f5c10ba4c57eee92cb6a7f8fbd36788a2";

/** For the scripts of programs: say how far it is, and start something that comes back when it fails. */
const TOOLS = `step() { echo "$1"; [ ! -d /opt/noderune/web ] || echo "$1" > /opt/noderune/web/step; }
keep_running() {
  setsid nohup bash -c 'while :; do "$@"; sleep 2; done' keep "$@" > /opt/noderune/program.log 2>&1 &
}`;

/**
 * The start command of a machine. Logging in works right away: the installation runs beside the image's own
 * start script, and \`noderune\` (also shown at every login) says how far it is.
 */
export function setup(install: string, ready: string, webPort?: number): string {
  return `mkdir -p /opt/noderune${webPort ? gate(webPort) : ""}
cat > /opt/noderune/setup.sh <<'END_SETUP'
export DEBIAN_FRONTEND=noninteractive
${webPort ? `${TOOLS}\n` : ""}${install.trim()}
END_SETUP
cat > /opt/noderune/install <<'END_INSTALL'
#!/bin/bash
echo installing > /opt/noderune/state
if bash -eo pipefail /opt/noderune/setup.sh > /opt/noderune/setup.log 2>&1
then echo ready > /opt/noderune/state; [ ! -d /opt/noderune/web ] || touch /opt/noderune/web/ready
else echo failed > /opt/noderune/state; [ ! -d /opt/noderune/web ] || echo "The installation failed. Stop this machine and start another one." > /opt/noderune/web/step
fi
END_INSTALL
cat > /opt/noderune/ready <<'END_READY'
${ready.trim()}
END_READY
cat > /usr/local/bin/noderune <<'END_COMMAND'
#!/bin/bash
case "$(cat /opt/noderune/state)" in
  ready) cat /opt/noderune/ready ;;
  failed) echo "The setup did not finish. See /opt/noderune/setup.log, or try again: /opt/noderune/install" ;;
  *) echo "Still installing. Type noderune to look again, or watch it: tail -f /opt/noderune/setup.log" ;;
esac
END_COMMAND
chmod +x /usr/local/bin/noderune /opt/noderune/install
echo '[ -t 1 ] && noderune' >> /root/.bashrc
/opt/noderune/install &
exec /start.sh`;
}

export const CODING_AGENTS = setup(
  `${NODE}
npm install -g --no-audit --no-fund --allow-scripts=@anthropic-ai/claude-code,@opencode/cli \\
  @anthropic-ai/claude-code@latest @openai/codex@latest @opencode/cli@latest
claude --version
codex --version
opencode --version`,
  `
Ready. Open a session that survives a lost connection:  tmux new -s agent
Then start one of these and sign in with your own account or key:
  claude      Claude Code
  codex       Codex (without a browser here: codex login --device-auth)
  opencode    OpenCode`,
);

/** Lets an agent pay from its owner's agent wallet. A file of this site, like the task board. */
export const WALLET_URL = "https://noderune.com/machine/wallet-2.mjs";
export const WALLET_HASH = "c8c758af4da727859662b28b948e0a8a0edd9baf8014b466eb350081af25a62a";

export const AGENT_WALLET = setup(
  `export HOME=/root
${NODE}
curl -fsSL --retry 5 -o /opt/noderune/wallet.mjs ${WALLET_URL}
echo "${WALLET_HASH}  /opt/noderune/wallet.mjs" | sha256sum -c -
printf '#!/bin/bash\\nexec node /opt/noderune/wallet.mjs "$@"\\n' > /usr/local/bin/wallet
chmod +x /usr/local/bin/wallet
wallet address > /opt/noderune/agent-address
npm install -g --no-audit --no-fund --allow-scripts=@anthropic-ai/claude-code \\
  @anthropic-ai/claude-code@latest @openai/codex@latest
claude mcp add --scope user wallet -- wallet mcp
codex mcp add wallet -- wallet mcp
{ echo; echo "This agent's address, for https://noderune.com/agents:"; echo "  $(cat /opt/noderune/agent-address)"; } >> /opt/noderune/ready`,
  `
Ready. First connect your agent wallet: copy the address below to https://noderune.com/agents,
then run the line that page shows you:  wallet use <your wallet>
Then open a session that survives a lost connection:  tmux new -s agent
and start an agent with your own account. It already knows the wallet:
  claude      Claude Code
  codex       Codex (without a browser here: codex login --device-auth)`,
);

export const TASK_BOARD = setup(
  `${NODE}
npm install -g --no-audit --no-fund --allow-scripts=@opencode/cli @opencode/cli@latest
opencode --version
curl -fsSL --retry 5 -o /opt/noderune/board.mjs ${BOARD_URL}
echo "${BOARD_HASH}  /opt/noderune/board.mjs" | sha256sum -c -
setsid nohup bash -c "while :; do node /opt/noderune/board.mjs; sleep 2; done" > /opt/noderune/board.log 2>&1 &
until curl -s -o /dev/null http://127.0.0.1:8720/; do sleep 0.5; done
echo "  http://127.0.0.1:8720/#$(cat /root/.noderune/board-token)" >> /opt/noderune/ready`,
  `
Ready. Your tasks and code stay on this machine. Projects are in /root/work.
Open the board from home: run the SSH command with -L on the Machines page, keep that window open,
then use this link. Whoever has it can give the agent work, so keep it to yourself:`,
);

export const OPENCLAW = setup(
  `${NODE}
npm install -g --no-audit --no-fund --allow-scripts=openclaw openclaw@latest
openclaw --version`,
  `
Ready. Set it up once with your own model account:  openclaw onboard
Then keep it running in a session of its own:
  tmux new -s claw
  openclaw gateway --port 18789 --bind loopback
The gateway then answers on this machine only. Reach it from home through SSH.`,
);

export const LOCAL_MODEL = setup(
  `
curl -fsSL --retry 5 https://ollama.com/install.sh | sh
# On a kept disk the model is downloaded once and is there at the next rental.
models=/root/.ollama/models
if mountpoint -q /workspace; then models=/workspace/ollama; fi
mkdir -p "$models"
OLLAMA_HOST=127.0.0.1:11434 OLLAMA_KEEP_ALIVE=-1 OLLAMA_MODELS="$models" nohup ollama serve > /opt/noderune/ollama.log 2>&1 &
for i in $(seq 60); do ollama list && break; sleep 1; done
ollama pull gpt-oss:20b
# The first answer takes minutes while the GPU warms up, later ones under a second.
ollama run gpt-oss:20b "Reply with one word." > /dev/null`,
  `
Ready. Talk to the model here:  ollama run gpt-oss:20b
Programs on this machine reach it at http://127.0.0.1:11434
Other models: ollama.com/library, then  ollama pull NAME`,
);
