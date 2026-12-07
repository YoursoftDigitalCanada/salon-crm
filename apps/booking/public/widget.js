/*
 * Salon booking widget (PLAN.md §2D "Embeddable widget"): put the salon's booking page on its own website.
 *
 *   <script src="https://<booking site>/widget.js" data-salon="glow-studio" async></script>
 *
 * Options (all optional except data-salon):
 *   data-mode="button" (default)  a floating "Book now" button that opens booking over the page
 *   data-mode="inline"            the booking page right on the page, growing with its content
 *   data-target="#book"           inline: the element to put it in (default: right after this script)
 *   data-label="Book now"         the button's text
 *   data-color="#7c5cff"          the button's colour
 *   data-position="left"          the button's corner (default: right)
 * Any element with a data-salon-book attribute also opens booking, and so does window.SalonBooking.open().
 * The page hears "salon-booking:booked" on document when a booking is made (for its own analytics).
 *
 * Structure adapted from the agent repo's website chat widget (apps/web/public/widget.js: currentScript + data
 * attributes, a shadow-DOM host so the site's CSS can't reach it, the fixed corner button and its mobile rules).
 */
(function () {
  "use strict";

  var script = document.currentScript;
  if (!script) return;

  var slug = (script.getAttribute("data-salon") || "").trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug)) {
    console.warn("[Salon booking] data-salon must be the salon's booking name, e.g. data-salon=\"glow-studio\".");
    return;
  }
  var origin = new URL(script.src, window.location.href).origin;
  var url = origin + "/b/" + encodeURIComponent(slug) + "?embed=1";
  var mode = script.getAttribute("data-mode") === "inline" ? "inline" : "button";
  var label = (script.getAttribute("data-label") || "").trim().slice(0, 40) || "Book now";
  var color = script.getAttribute("data-color") || "";
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color)) color = "#7c5cff";
  var side = script.getAttribute("data-position") === "left" ? "left" : "right";

  function frame(extra) {
    var f = document.createElement("iframe");
    f.src = url;
    f.title = label;
    f.setAttribute("allow", "payment");
    f.setAttribute("data-salon-booking-frame", slug);
    f.style.cssText = "display:block;width:100%;border:0;background:transparent;" + (extra || "");
    return f;
  }

  function booked() {
    document.dispatchEvent(new CustomEvent("salon-booking:booked", { detail: { salon: slug } }));
  }

  /* ---------------- inline ---------------- */

  if (mode === "inline") {
    var sel = script.getAttribute("data-target");
    var target = sel ? document.querySelector(sel) : null;
    var inline = frame("height:640px;");
    inline.setAttribute("loading", "lazy");
    if (target) target.appendChild(inline);
    else script.parentNode.insertBefore(inline, script.nextSibling);
    window.addEventListener("message", function (e) {
      if (e.origin !== origin || e.source !== inline.contentWindow || !e.data) return;
      if (e.data.type === "salon-booking:height" && typeof e.data.height === "number")
        inline.style.height = Math.max(320, Math.min(e.data.height, 20000)) + "px";
      if (e.data.type === "salon-booking:booked") booked();
    });
    return;
  }

  /* ---------------- floating button ---------------- */

  var host = document.createElement("div");
  host.setAttribute("data-salon-booking", slug);
  var root = host.attachShadow({ mode: "open" });
  var style = document.createElement("style");
  style.textContent =
    ":host{all:initial}" +
    ".btn{position:fixed;bottom:20px;" + side + ":20px;z-index:2147483000;display:flex;align-items:center;gap:8px;" +
    "border:0;border-radius:999px;padding:14px 22px;background:" + color + ";color:#fff;cursor:pointer;" +
    "font:600 15px/1 Inter,ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;box-shadow:0 14px 34px rgba(0,0,0,.22)}" +
    ".btn:focus-visible{outline:3px solid #fff;outline-offset:-6px}" +
    ".veil{position:fixed;inset:0;z-index:2147483001;background:rgba(15,15,30,.55);display:flex;align-items:center;justify-content:center}" +
    ".veil[hidden]{display:none}" +
    ".panel{position:relative;width:min(480px,calc(100vw - 32px));height:min(780px,calc(100vh - 48px));background:#fff;border-radius:18px;" +
    "overflow:hidden;box-shadow:0 30px 80px rgba(0,0,0,.35);display:flex;flex-direction:column}" +
    ".close{position:absolute;top:10px;right:10px;z-index:1;width:36px;height:36px;border:0;border-radius:999px;" +
    "background:rgba(20,20,40,.08);color:#1b1b2f;font:400 22px/1 system-ui;cursor:pointer}" +
    ".close:focus-visible{outline:3px solid " + color + "}" +
    "iframe{flex:1}" +
    "@media (max-width:520px){.panel{width:100vw;height:100%;border-radius:0}.btn{bottom:14px;" + side + ":14px}}";
  root.appendChild(style);

  var button = document.createElement("button");
  button.type = "button";
  button.className = "btn";
  button.setAttribute("part", "button");
  button.setAttribute("aria-haspopup", "dialog");
  button.textContent = label;
  root.appendChild(button);

  var veil = document.createElement("div");
  veil.className = "veil";
  veil.hidden = true;
  var panel = document.createElement("div");
  panel.className = "panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-label", label);
  var close = document.createElement("button");
  close.type = "button";
  close.className = "close";
  close.setAttribute("aria-label", "Close");
  close.textContent = "×";
  panel.appendChild(close);
  veil.appendChild(panel);
  root.appendChild(veil);

  var popup = null; // made on first open, then kept, so closing and opening again keeps the client's place
  var opener = null;
  var overflow = "";

  function open(from) {
    if (!veil.hidden) return;
    opener = from || document.activeElement;
    if (!popup) {
      popup = frame("height:100%;");
      panel.appendChild(popup);
    }
    overflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
    veil.hidden = false;
    close.focus();
  }
  function shut() {
    if (veil.hidden) return;
    veil.hidden = true;
    document.documentElement.style.overflow = overflow;
    if (opener && opener.focus) opener.focus();
  }

  button.addEventListener("click", function () {
    open(button);
  });
  close.addEventListener("click", shut);
  veil.addEventListener("click", function (e) {
    if (e.target === veil) shut();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") shut();
  });
  document.addEventListener("click", function (e) {
    var el = e.target && e.target.closest ? e.target.closest("[data-salon-book]") : null;
    if (!el) return;
    e.preventDefault();
    open(el);
  });
  window.addEventListener("message", function (e) {
    if (!popup || e.origin !== origin || e.source !== popup.contentWindow || !e.data) return;
    if (e.data.type === "salon-booking:booked") booked();
    if (e.data.type === "salon-booking:escape") shut();
  });

  window.SalonBooking = { open: function () { open(); }, close: shut };

  if (document.body) document.body.appendChild(host);
  else document.addEventListener("DOMContentLoaded", function () { document.body.appendChild(host); });
})();
