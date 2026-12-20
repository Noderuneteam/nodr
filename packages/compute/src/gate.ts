/**
 * The door in front of a program that opens in the browser. The provider gives every machine an HTTPS
 * address that anyone can reach, so Caddy stands there and lets in only who has this rental's secret link.
 * Programs themselves listen inside the machine only.
 */

/** Port the provider publishes. */
export const WEB_PORT = 8791;

/** Address of the program, for the renter only: whoever has it can use the machine. */
export const webLink = (machineId: string, token: string) =>
  `https://${machineId}-${WEB_PORT}.proxy.runpod.net/open/${token}`;

const CADDY =
  "0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75";

/** Shown until the program runs. It asks every few seconds how far the installation is. */
const WAIT_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Getting ready</title>
<style>:root{color-scheme:dark}body{margin:0;min-height:100dvh;display:grid;place-content:center;padding:24px;background:#000;color:#f3f2ee;font:17px/1.55 "Schibsted Grotesk",system-ui,sans-serif}h1{font-size:30px;letter-spacing:-.02em;margin:0 0 8px;font-weight:600}p{margin:0;color:#a3a19a;max-width:46ch}</style>
<h1 id="h">Getting ready</h1><p id="p" role="status">The machine is starting.</p><p style="margin-top:16px">This page opens the program by itself.</p>
<script>const tick=async()=>{try{const r=await fetch("/noderune-step",{cache:"no-store"});if(r.headers.get("x-noderune")!=="wait")return location.reload();const t=(await r.text()).trim();if(t)document.getElementById("p").textContent=t}catch{}setTimeout(tick,3000)};tick()</script></html>`;

/** Caddy reads the two names from its environment when it starts. The token is hex, so it is safe in the pattern. */
export const caddyfile = (port: number, dir = "/opt/noderune/web") => `{
	admin off
	auto_https off
	persist_config off
}
:${WEB_PORT} {
	header X-Robots-Tag noindex
	header Content-Security-Policy "frame-ancestors 'self'"
	@open path /open/{$NODERUNE_TOKEN}
	handle @open {
		header Set-Cookie "noderune={$NODERUNE_TOKEN}; Path=/; HttpOnly; Secure; SameSite=Lax"
		header Referrer-Policy no-referrer
		header Cache-Control no-store
		redir * / 303
	}
	@stranger not header_regexp Cookie "(^|; ?)noderune={$NODERUNE_TOKEN}(;|$)"
	handle @stranger {
		respond "Open this machine from your page on noderune.com." 403
	}
	# Pages of other machines share the provider's domain, so the cookie alone is not enough.
	@foreign {
		header Origin *
		not header Origin "https://{$NODERUNE_HOST}"
	}
	handle @foreign {
		respond 403
	}
	@ready file {
		root ${dir}
		try_files ready
	}
	handle @ready {
		reverse_proxy 127.0.0.1:${port} {
			header_up Host {$NODERUNE_HOST}
			header_up -Cookie "noderune=[0-9a-f]*;? ?"
		}
	}
	handle {
		header X-Noderune wait
		header Cache-Control no-store
		root * ${dir}
		@step path /noderune-step
		rewrite @step /step
		@page not path /step
		rewrite @page /wait.html
		file_server
	}
}
`;

/** Start the door before anything is installed, so the renter sees what happens. */
export const gate = (port: number) => `
mkdir -p /opt/noderune/web
cat > /opt/noderune/web/wait.html <<'END_WAIT'
${WAIT_PAGE}
END_WAIT
echo "The machine is starting." > /opt/noderune/web/step
rm -f /opt/noderune/web/ready
cat > /opt/noderune/Caddyfile <<'END_CADDY'
${caddyfile(port)}END_CADDY
export NODERUNE_HOST="$RUNPOD_POD_ID-${WEB_PORT}.proxy.runpod.net"
(
  set -eo pipefail
  curl -fsSL --retry 5 -o /tmp/caddy.tar.gz https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_amd64.tar.gz
  echo "${CADDY}  /tmp/caddy.tar.gz" | sha512sum -c -
  tar xzf /tmp/caddy.tar.gz -C /opt/noderune caddy
  rm /tmp/caddy.tar.gz
  while :; do /opt/noderune/caddy run --config /opt/noderune/Caddyfile --adapter caddyfile; sleep 2; done
) > /opt/noderune/door.log 2>&1 &`;
