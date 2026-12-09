// Prints the nginx site for a Docker-less VPS deploy (infra/vps/deploy.sh): the same routing and security headers as
// infra/Caddyfile.prod and infra/Caddyfile.static, for four hosts of any name. Inputs come from the environment:
// WEB_HOST API_HOST BOOKING_HOST VOICE_HOST APP_DIR CERT_NAME, and TLS=on|off (off: HTTP only, used once on the first
// deploy so certbot can prove the hosts; on: HTTP redirects to HTTPS with the certificate CERT_NAME).
// Not covered here: salons' own domains (book.glowstudio.ca) need a certificate each; Caddy issues those on demand,
// nginx can't (infra/vps/README.md "Known limits").
const need = (k) => {
  const v = process.env[k];
  if (!v || !/^[a-z0-9./_-]+$/i.test(v))
    throw new Error(`nginx-site: ${k} missing or not a plain host/path`);
  return v;
};
const WEB = need("WEB_HOST");
const API = need("API_HOST");
const BOOK = need("BOOKING_HOST");
const VOICE = need("VOICE_HOST");
const APP = need("APP_DIR");
const TLS = process.env.TLS === "on";
const CERT = TLS ? need("CERT_NAME") : "";
const EXTRA = (process.env.CSP_CONNECT_EXTRA ?? "").replace(/[";]/g, "");

// Copied from infra/Caddyfile.prod (csp_web / csp_booking), with api.{$DOMAIN} and voice.{$DOMAIN} replaced by the
// real hosts. The script hash is the dashboard's inline theme script (apps/api/test/security-pass.spec.ts checks it).
const CSP_WEB = `default-src 'self'; script-src 'self' 'sha256-/5RRHz+aPvbvtuvXdrbIaWggLHY0xfP2uZi/hMKv2tg=' https://challenges.cloudflare.com https://hcaptcha.com https://*.hcaptcha.com https://connect.facebook.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://hcaptcha.com https://*.hcaptcha.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; media-src 'self' blob:; connect-src 'self' https://${API} wss://${API} wss://${VOICE} https://${VOICE} https://hcaptcha.com https://*.hcaptcha.com https://*.sentry.io https://graph.facebook.com https://www.facebook.com ${EXTRA}; frame-src 'self' blob: https://challenges.cloudflare.com https://hcaptcha.com https://*.hcaptcha.com https://www.facebook.com https://web.facebook.com; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`;
const cspBooking = (ancestors) =>
  `default-src 'self'; script-src 'self' https://challenges.cloudflare.com https://hcaptcha.com https://*.hcaptcha.com; style-src 'self' 'unsafe-inline' https://hcaptcha.com https://*.hcaptcha.com; font-src 'self' data:; img-src 'self' data: blob: https:; connect-src 'self' https://${API} https://hcaptcha.com https://*.hcaptcha.com https://*.sentry.io ${EXTRA}; frame-src https://challenges.cloudflare.com https://hcaptcha.com https://*.hcaptcha.com; object-src 'none'; base-uri 'self'; form-action 'self' https:; frame-ancestors ${ancestors}`;

const h = (name, value) => `    add_header ${name} "${value}" always;`;
// nginx drops the server's add_header lines in any location that has its own, so every location repeats them all.
const common = [
  h("Strict-Transport-Security", "max-age=31536000; includeSubDomains"),
  h("X-Content-Type-Options", "nosniff"),
  h("Referrer-Policy", "strict-origin-when-cross-origin"),
];
const webHeaders = [
  ...common,
  h("Content-Security-Policy", CSP_WEB),
  h("X-Frame-Options", "DENY"),
  h("Permissions-Policy", "camera=(), geolocation=(), microphone=(self), payment=(self)"),
  h("Cross-Origin-Opener-Policy", "same-origin-allow-popups"),
];
const bookingPermissions = h(
  "Permissions-Policy",
  "camera=(), geolocation=(), microphone=(), payment=(self)",
);
const framable = [...common, h("Content-Security-Policy", cspBooking("*")), bookingPermissions];
const unframable = [
  ...common,
  h("Content-Security-Policy", cspBooking("'none'")),
  h("X-Frame-Options", "DENY"),
  bookingPermissions,
];

const listen = (host) =>
  TLS
    ? `    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
    server_name ${host};
    ssl_certificate /etc/letsencrypt/live/${CERT}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${CERT}/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;`
    : `    listen 80;
    listen [::]:80;
    server_name ${host};`;

// A built single-page app (infra/Caddyfile.static): hashed assets cached for a year, index.html never.
const spa = (host, dir, pageHeaders, extraLocations = "") => `server {
${listen(host)}
    server_tokens off;
    root ${APP}/apps/${dir}/dist;
    gzip on;
    gzip_types text/css application/javascript application/json image/svg+xml;
${extraLocations}
    location /assets/ {
${pageHeaders.join("\n")}
        add_header Cache-Control "public, max-age=31536000, immutable" always;
        try_files $uri =404;
    }
    location / {
${pageHeaders.join("\n")}
        add_header Cache-Control "no-cache" always;
        try_files $uri /index.html;
    }
}`;

const proxy = (host, port, { readTimeout, hidden }) => `server {
${listen(host)}
    server_tokens off;
    client_max_body_size 30m;
    # Internal-only paths (Caddyfile.prod): the certificate check and the Prometheus metrics.
    location ~ ^/api/v1/(${hidden})(/|$) {
        return 404;
    }
    location / {
${common.join("\n")}
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $salon_connection_upgrade;
        proxy_set_header Host $host;
        # Only nginx's own view of the client: a client can't choose the address its rate limits count.
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout ${readTimeout};
        proxy_send_timeout ${readTimeout};
    }
}`;

const redirects = TLS
  ? `server {
    listen 80;
    listen [::]:80;
    server_name ${WEB} ${API} ${BOOK} ${VOICE};
    server_tokens off;
    return 301 https://$host$request_uri;
}

`
  : "";

const unframableLocation = `    location ~ ^/(manage|review|unsubscribe) {
${unframable.join("\n")}
        add_header Cache-Control "no-cache" always;
        try_files $uri /index.html;
    }`;

process.stdout
  .write(`# Salon CRM: written by infra/vps/deploy.sh from infra/vps/nginx-site.mjs. Do not edit here: edit the generator.
map $http_upgrade $salon_connection_upgrade {
    default upgrade;
    ''      close;
}

${redirects}${spa(WEB, "web", webHeaders)}

${spa(BOOK, "booking", framable, unframableLocation)}

${proxy(API, 4510, { readTimeout: "300s", hidden: "internal|metrics" })}

${proxy(VOICE, 4530, { readTimeout: "3600s", hidden: "metrics" })}
`);
