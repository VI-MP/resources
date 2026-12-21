// resources.vimp.app's pages, from the API (docs/API.md). Every text from the API goes in with textContent:
// nothing a publisher wrote is ever read as HTML. READMEs are Markdown, turned into DOM nodes by md.js the same way.
// The page's own texts come from t() and tn() (i18n.js, public/locales/*.json).
import { renderMarkdown } from "./md.js";
import { t, tn, lang, ready } from "./i18n.js";

const view = document.getElementById("view");
let me = { user: null, admin: false };

// ---- little helpers ---------------------------------------------------------------------------------------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
async function api(path, init = {}) {
  const res = await fetch(path, { credentials: "same-origin", ...init });
  let body = {};
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) { const e = new Error(body.error || `HTTP ${res.status}`); e.body = body; e.status = res.status; throw e; }
  return body;
}
const post = (path, data) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
const size = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const when = (ms) => new Date(ms).toLocaleDateString(lang(), { year: "numeric", month: "short", day: "numeric" });
const KIND = { server: "kind.server", page: "kind.page", theme: "kind.theme" };
const kindTag = (k) => h("span", { class: `tag ${k === "server" ? "server" : "personal"}` }, KIND[k] ? t(KIND[k]) : k);
const STATUS = { approved: "status.approved", pending: "status.pending", rejected: "status.rejected" };
const statusTag = (s) => h("span", { class: `tag ${s}` }, STATUS[s] ? t(STATUS[s]) : s);
const show = (...els) => { view.replaceChildren(...els); window.scrollTo(0, 0); };
const error = (e) => h("div", { class: "note err" }, e.message || String(e));
const stripe = () => h("div", { class: "stripe" }, h("i"), h("i"), h("i"));
const head = (title) => h("div", { class: "head" }, h("h2", {}, title), stripe());
const logo = () => h("span", { class: "vimp" }, h("span", { class: "vi sun" }, "VI"), h("span", { class: "dp" }, h("i"), h("i")), h("span", {}, "MP"));
const signIn = () => h("a", { class: "btn", href: "/auth/discord" }, t("who.sign_in"));

// ---- who is signed in -------------------------------------------------------------------------------------
async function loadMe() {
  try { me = await api("/api/me"); } catch { me = { user: null }; }
  const who = document.getElementById("who");
  document.getElementById("nav-mine").hidden = !me.user;
  document.getElementById("nav-admin").hidden = !me.admin;
  const signOut = () => h("button", { class: "out", type: "button", onclick: async () => {
    await post("/auth/logout", {}); location.hash = "#/"; location.reload();
  } }, t("who.sign_out"));
  if (me.user) {
    if (me.github) {
      const menu = h("details", { class: "account-menu", onkeydown: (e) => {
        if (e.key === "Escape" && menu.open) { menu.open = false; menu.querySelector("summary").focus(); }
      } },
      h("summary", { "aria-label": t("account.menu", { name: me.user.name }) },
        me.user.avatar && h("img", { src: me.user.avatar, alt: "" }),
        h("span", { class: "name" }, me.user.name),
        h("span", { class: "account-menu-label" }, t("account.label")),
        h("span", { class: "account-menu-chevron", "aria-hidden": "true" })),
      h("div", { class: "account-menu-panel" },
        h("div", { class: "account-menu-heading" },
          h("h2", {}, t("github.title")),
          h("span", { class: `account-link-status${me.github.login ? " connected" : ""}` },
            me.github.login ? t("github.connected") : t("github.not_linked"))),
        h("p", { class: "account-menu-description" }, me.github.login ? t("github.linked_description") : t("github.description")),
        me.github.login && h("p", { class: "account-menu-identity" }, t("github.linked", { login: me.github.login })),
        me.github.login
          ? h("button", { class: "account-unlink", type: "button", onclick: async () => {
            try {
              await post("/auth/github/unlink", {});
              await loadMe();
              const next = who.querySelector(".account-menu");
              if (next) { next.open = true; next.querySelector("summary").focus(); }
            } catch (e) { alert(e.message); }
          } }, t("github.unlink"))
          : h("form", { method: "post", action: "/auth/github" },
            h("button", { class: "btn small", type: "submit" }, t("github.link"))),
        h("div", { class: "account-menu-signout" }, signOut())));
      who.replaceChildren(menu);
    } else {
      who.replaceChildren(me.user.avatar ? h("img", { src: me.user.avatar, alt: "" }) : "",
        h("span", { class: "name" }, me.user.name), signOut());
    }
  } else {
    who.replaceChildren(h("a", { class: "signin", href: "/auth/discord" }, t("who.sign_in")));
  }
}

document.addEventListener("click", (e) => {
  const menu = document.querySelector(".account-menu[open]");
  if (menu && !menu.contains(e.target)) menu.open = false;
});

// ---- browse -----------------------------------------------------------------------------------------------
const browseState = { kind: "", q: "" };
async function browse() {
  const grid = h("div", { class: "grid" });
  const search = h("input", { type: "search", placeholder: t("browse.search"), value: browseState.q });
  const chips = [["", "browse.all"], ["official", "browse.official"], ["server", "browse.server"], ["personal", "browse.personal"]].map(([k, label]) =>
    h("button", { class: `chip${browseState.kind === k ? " on" : ""}`, onclick: () => { browseState.kind = k; browse(); } }, t(label)));
  let timer;
  search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => { browseState.q = search.value; fill(); }, 250); });
  show(
    h("header", { class: "hero" },
      h("div", { class: "disc" }),
      logo(),
      h("span", { class: "sig" }, "resources"),
      h("p", { class: "lead" }, t("browse.lead")),
      h("div", { class: "btns" },
        h("a", { class: "btn", href: "#all" , onclick: (e) => { e.preventDefault(); document.getElementById("all").scrollIntoView(); } }, t("browse.browse")),
        h("a", { class: "btn ghost", href: "#/upload" }, t("browse.publish")),
        h("a", { class: "btn ghost", href: "https://vimp.app" }, t("browse.get")))),
    h("section", { id: "all" }, head(t("browse.head")), h("div", { class: "bar" }, search, ...chips), grid),
  );
  async function fill() {
    const q = new URLSearchParams();
    if (browseState.q) q.set("q", browseState.q);
    if (browseState.kind === "official") q.set("official", "1");
    else if (browseState.kind) q.set("kind", browseState.kind);
    try {
      const { resources } = await api(`/api/resources?${q}`);
      grid.replaceChildren(...(resources.length ? resources.map(card) : [h("div", { class: "empty" }, t("browse.empty"))]));
    } catch (e) { grid.replaceChildren(error(e)); }
  }
  fill();
}
// A card's picture: the resource's cover, or, without one, its initials on the kind's colour.
const cover = (r) => h("div", { class: "cover" },
  r.cover ? h("img", { src: r.cover, alt: "", loading: "lazy", decoding: "async" })
    : h("span", { class: "initials", "aria-hidden": "true" }, (r.title || r.name).replace(/^VI:?MP\s+/i, "").split(/[\s-]+/).slice(0, 2).map((w) => w[0] || "").join("").toUpperCase()));
function card(r) {
  return h("a", { class: `card ${r.official ? "official" : r.kind === "server" ? "server" : "personal"}`, href: `#/r/${r.name}` },
    cover(r),
    h("div", { class: "meta" }, kindTag(r.kind), r.official && h("span", { class: "tag official" }, t("tag.official"))),
    h("h3", {}, r.title),
    h("p", {}, r.summary),
    h("div", { class: "meta" }, h("span", {}, h("b", {}, `v${r.latest}`)), h("span", {}, tn("card.downloads", r.downloads)), h("span", {}, t("card.by", { authors: r.authors.join(", ") }))),
  );
}

// ---- one resource -----------------------------------------------------------------------------------------
async function resource(name) {
  let d;
  try { d = await api(`/api/resources/${encodeURIComponent(name)}`); } catch (e) { return show(error(e)); }
  const r = d.resource;
  const latest = d.versions.find((v) => v.version === r.latest) || d.versions[0];
  const side = h("aside", { class: "side" },
    h("div", { class: "panel accent" },
      h("h3", {}, t("res.install")),
      r.kind === "server"
        ? h("p", { class: "muted" }, t("res.install.server"))
        : h("p", { class: "muted" }, t("res.install.personal")),
      latest && latest.status === "approved" && h("a", { class: "btn ghost", href: latest.url }, t("res.download", { version: latest.version, size: size(latest.size) })),
      r.homepage && h("a", { class: "btn ghost", href: r.homepage, rel: "noopener nofollow ugc", target: "_blank" }, sourceLabel(r.homepage)),
    ),
    d.mine && h("div", { class: "panel" },
      h("h3", {}, d.admin ? t("res.admin") : t("res.yours")),
      h("a", { class: "btn", href: `#/edit/${r.name}` }, t("res.edit")),
      d.admin && h("div", { class: "toggles" },
        toggle(t("tag.official"), r.official, (on) => setFlags(r.name, { official: on })),
        toggle(t("tag.hidden"), r.hidden, (on) => setFlags(r.name, { hidden: on }))),
    ),
    h("div", { class: "panel" },
      h("h3", {}, t("res.about")),
      h("dl", { class: "kv" },
        h("dt", {}, t("res.name")), h("dd", { class: "mono" }, r.name),
        h("dt", {}, t("res.authors")), h("dd", {}, r.authors.join(", ")),
        h("dt", {}, t("res.license")), h("dd", {}, r.license),
        latest && latest.minVimp && [h("dt", {}, "VI:MP"), h("dd", {}, t("res.min_vimp", { version: latest.minVimp }))],
        latest && latest.dependencies.length > 0 && [h("dt", {}, t("res.needs")), h("dd", {}, latest.dependencies.join(", "))],
        r.homepage && [h("dt", {}, t("res.home")), h("dd", {}, h("a", { href: r.homepage, rel: "noopener nofollow ugc", target: "_blank" }, r.homepage.replace(/^https:\/\/(www\.)?/, "")))],
        r.owner && [h("dt", {}, t("res.owner")), h("dd", {}, r.owner)],
        h("dt", {}, t("res.downloads")), h("dd", {}, String(r.downloads)),
      ),
    ),
    me.user && !d.mine && h("button", { class: "ghost", style: "margin-top:16px", onclick: () => reportIt(r.name, latest && latest.version) }, t("res.report")),
  );
  const convars = latest && latest.convars.length > 0 && h("div", {},
    head(t("res.settings")),
    h("div", { class: "tablewrap" }, h("table", {}, h("tr", {}, h("th", {}, t("res.convar")), h("th", {}, t("res.default")), h("th", {}, t("res.what"))),
      ...latest.convars.map((c) => h("tr", {}, h("td", { class: "mono" }, c.name), h("td", { class: "mono" }, c.default ?? ""), h("td", {}, c.description ?? ""))))));
  const versions = h("div", { class: "tablewrap" }, h("table", {},
    h("tr", {}, h("th", {}, t("res.version")), h("th", {}, t("res.published")), h("th", {}, t("res.size")), h("th", {}, "SHA-256"), d.mine && h("th", {}, t("res.status"))),
    ...d.versions.map((v) => h("tr", {},
      h("td", {}, v.status === "approved" || d.mine ? h("a", { href: v.url }, v.version) : v.version),
      h("td", {}, when(v.createdAt)), h("td", {}, size(v.size)), h("td", { class: "mono" }, v.sha256),
      d.mine && h("td", {}, statusTag(v.status), v.reason ? h("div", { class: "muted" }, v.reason) : "",
        v.status !== "approved" && (v.cover || (v.screenshots || []).length > 0) && h("div", { class: "row", style: "margin-top:8px" },
          h("button", { class: "ghost small", onclick: () => zoom([v.cover, ...(v.screenshots || [])].filter(Boolean), 0, `${r.title} ${v.version}`) }, t("res.pictures"))),
        d.admin && h("div", { class: "row", style: "margin-top:8px" },
          v.status !== "approved" && h("button", { class: "ok small", onclick: () => reviewVersion(r.name, v.version, true).then(() => resource(r.name)) }, t("res.approve")),
          v.status !== "rejected" && h("button", { class: "bad small", onclick: () => reviewVersion(r.name, v.version, false).then(() => resource(r.name)) }, t("res.reject"))))))));
  show(
    h("div", { class: "meta" }, kindTag(r.kind), r.official && h("span", { class: "tag official" }, t("tag.official")), r.hidden && h("span", { class: "tag rejected" }, t("tag.hidden"))),
    h("h1", {}, r.title),
    h("p", { class: "lead" }, r.summary),
    gallery(r.title, [r.cover, ...(r.screenshots || [])].filter(Boolean)),
    h("div", { class: "detail" },
      h("div", { style: "min-width:0" },
        r.readme ? h("article", { class: "md", onclick: readmeAnchor }, renderMarkdown(r.readme, { dropTitle: [r.name, r.title], shift: 1, idPrefix: "readme-" }))
          : h("p", { class: "muted" }, t("res.no_readme")),
        convars, head(t("res.versions")), versions),
      side),
  );
}
// The cover and the screenshots: one big picture, the others beside it; a click shows one at full size.
function gallery(title, pics) {
  if (!pics.length) return null;
  const big = h("img", { src: pics[0], alt: t("res.picture", { title, n: 1 }) });
  const main = h("button", { class: "shot main", type: "button", onclick: () => zoom(pics, pics.indexOf(big.getAttribute("src")), title) }, big);
  const thumbs = pics.length > 1 && h("div", { class: "thumbs" }, ...pics.map((src, i) =>
    h("button", { class: `shot${i === 0 ? " on" : ""}`, type: "button", "aria-label": t("res.picture", { title, n: i + 1 }), onclick: (e) => {
      big.src = src;
      big.alt = t("res.picture", { title, n: i + 1 });
      for (const b of e.currentTarget.parentNode.children) b.classList.toggle("on", b === e.currentTarget);
    } }, h("img", { src, alt: "", loading: "lazy" }))));
  return h("section", { class: "gallery" }, main, thumbs);
}
function zoom(pics, at, title) {
  let i = Math.max(0, at);
  const img = h("img", {});
  const box = h("dialog", { class: "zoom", "aria-label": title });
  const go = (d) => { i = (i + d + pics.length) % pics.length; img.src = pics[i]; img.alt = t("res.picture", { title, n: i + 1 }); };
  box.append(img,
    pics.length > 1 && h("button", { class: "nav prev", type: "button", "aria-label": t("res.prev"), onclick: () => go(-1) }, "\u2039"),
    pics.length > 1 && h("button", { class: "nav next", type: "button", "aria-label": t("res.next"), onclick: () => go(1) }, "\u203a"),
    h("button", { class: "close", type: "button", "aria-label": t("res.close"), onclick: () => box.close() }, "\u00d7"));
  box.addEventListener("click", (e) => { if (e.target === box) box.close(); });
  box.addEventListener("keydown", (e) => { if (e.key === "ArrowLeft") go(-1); else if (e.key === "ArrowRight") go(1); });
  box.addEventListener("close", () => box.remove());
  document.body.append(box);
  go(0);
  box.showModal();
}
const sourceLabel = (url) => (/^https:\/\/(www\.)?github\.com\//.test(url) ? t("res.source_github") : /^https:\/\/(www\.)?gitlab\.com\//.test(url) ? t("res.source_gitlab") : t("res.website"));
function toggle(label, on, change) {
  const box = h("input", { type: "checkbox", checked: !!on });
  box.addEventListener("change", async () => { box.disabled = true; try { await change(box.checked); } catch (e) { box.checked = !box.checked; alert(e.message); } box.disabled = false; });
  return h("label", { class: "toggle" }, box, h("span", {}, label));
}
const setFlags = (name, flags) => post("/api/resource", { name, ...flags });
async function reviewVersion(name, version, approve) {
  let reason = "";
  if (!approve) { reason = prompt(t("res.reject_why", { name, version })); if (!reason) return; }
  try { await post("/api/admin/review", { name, version, approve, reason }); } catch (e) { alert(e.message); }
}

// ---- editing a page (its owner, or an admin) ----------------------------------------------------------------
async function edit(name) {
  let d;
  try { d = await api(`/api/resources/${encodeURIComponent(name)}`); } catch (e) { return show(error(e)); }
  if (!d.mine) return show(h("div", { class: "note err" }, t("edit.only_owner")));
  const r = d.resource;
  const edited = new Set(r.edited || []);
  let users = [];
  if (d.admin) { try { users = (await api("/api/admin/all")).users; } catch { /* the owner field stays as it is */ } }
  const out = h("div", {});
  const fields = {};
  const field = (key, label, input, hint) => {
    fields[key] = input;
    const undo = edited.has(key) && h("button", { type: "button", class: "ghost small", title: t("edit.undo_title"),
      onclick: async () => { await save({ fields: { [key]: null } }, t("edit.undo_done")); } }, t("edit.undo"));
    return h("div", { class: "field" }, h("label", {}, h("span", {}, label), edited.has(key) && h("span", { class: "tag pending" }, t("edit.edited")), undo), input, hint && h("small", { class: "muted" }, hint));
  };
  const text = (v, attrs = {}) => h("input", { type: "text", value: v || "", ...attrs });
  const readme = h("textarea", { rows: 18, spellcheck: "false" });
  readme.value = r.readme || "";
  const preview = h("article", { class: "md", onclick: readmeAnchor });
  const draw = () => preview.replaceChildren(renderMarkdown(readme.value, { dropTitle: [r.name, fields.title.value], shift: 1, idPrefix: "readme-" }));
  let timer;
  readme.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(draw, 150); });
  const list = (s) => s.split(",").map((x) => x.trim()).filter(Boolean);
  async function save(body, done) {
    out.replaceChildren(h("div", { class: "note" }, t("edit.saving")));
    try {
      await post("/api/resource", { name: r.name, ...body });
      await edit(r.name);
      view.prepend(h("div", { class: "note" }, done || t("edit.saved"), " ", h("a", { href: `#/r/${r.name}` }, t("edit.see"))));
    } catch (e) {
      out.replaceChildren(h("div", { class: "note err" }, e.message, e.body && e.body.problems && h("ul", { class: "problems" }, ...e.body.problems.map((p) => h("li", {}, p)))));
    }
  }
  const owner = d.admin && users.length > 0 && h("select", {}, ...users.map((u) => h("option", { value: u.id, selected: u.name === r.owner }, `${u.name} (${u.id})`)));
  const official = d.admin && h("input", { type: "checkbox", checked: !!r.official });
  const hidden = d.admin && h("input", { type: "checkbox", checked: !!r.hidden });
  const form = h("form", { class: "edit stack", onsubmit: (e) => {
    e.preventDefault();
    const f = {
      title: fields.title.value, summary: fields.summary.value, homepage: fields.homepage.value.trim() || null,
      license: fields.license.value, authors: list(fields.authors.value), tags: list(fields.tags.value), readme: readme.value,
    };
    // Send only what changed, so the rest keeps following the package.
    const was = { title: r.title, summary: r.summary, homepage: r.homepage || null, license: r.license, authors: r.authors, tags: r.tags, readme: r.readme || "" };
    for (const k of Object.keys(f)) if (JSON.stringify(f[k]) === JSON.stringify(was[k])) delete f[k];
    const body = { fields: f };
    if (d.admin) {
      if (official.checked !== !!r.official) body.official = official.checked;
      if (hidden.checked !== !!r.hidden) body.hidden = hidden.checked;
      if (owner && owner.value && users.find((u) => u.id === owner.value).name !== r.owner) body.owner = owner.value;
    }
    save(body);
  } },
    h("div", { class: "cols" },
      field("title", t("edit.title"), text(r.title, { maxlength: 48, required: true })),
      field("license", t("edit.license"), text(r.license, { maxlength: 40, required: true }), t("edit.license_hint"))),
    field("summary", t("edit.summary"), text(r.summary, { maxlength: 140, required: true }), t("edit.summary_hint")),
    field("homepage", t("edit.homepage"), text(r.homepage, { placeholder: "https://github.com/you/your-resource" }), t("edit.homepage_hint")),
    h("div", { class: "cols" },
      field("authors", t("edit.authors"), text(r.authors.join(", ")), t("edit.authors_hint")),
      field("tags", t("edit.tags"), text(r.tags.join(", ")), t("edit.tags_hint"))),
    d.admin && h("div", { class: "panel" }, h("h3", {}, t("res.admin")),
      h("div", { class: "toggles" }, h("label", { class: "toggle" }, official, h("span", {}, t("tag.official"))), h("label", { class: "toggle" }, hidden, h("span", {}, t("tag.hidden")))),
      owner && h("div", { class: "field" }, h("label", {}, h("span", {}, t("res.owner"))), owner, h("small", { class: "muted" }, t("edit.owner_hint")))),
    field("readme", t("edit.readme"), readme, t("edit.readme_hint")),
    h("div", { class: "row" }, h("button", { type: "submit" }, t("edit.save")), h("a", { class: "btn ghost", href: `#/r/${r.name}` }, t("edit.cancel"))),
    out,
  );
  show(
    h("div", { class: "meta" }, kindTag(r.kind), h("span", { class: "mono" }, r.name)),
    h("h1", {}, t("edit.heading", { title: r.title })),
    h("p", { class: "lead" }, t("edit.lead", { undo: t("edit.undo") })),
    h("div", { class: "editor" }, form, h("div", { class: "previewcol" }, h("h3", { class: "caps muted" }, t("edit.preview")), preview)),
  );
  draw();
}

// A README's own #links scroll to its headings: the page's routes use the hash too.
function readmeAnchor(e) {
  const a = e.target.closest && e.target.closest('a[href^="#"]');
  if (!a) return;
  e.preventDefault();
  const el = document.getElementById(`readme-${a.getAttribute("href").slice(1)}`);
  if (el) el.scrollIntoView({ behavior: "smooth" });
}
async function reportIt(name, version) {
  const reason = prompt(t("report.ask", { name }));
  if (!reason) return;
  try { await post("/api/report", { name, version, reason }); alert(t("report.thanks")); } catch (e) { alert(e.message); }
}

// ---- publish ----------------------------------------------------------------------------------------------
function upload() {
  if (!me.user) {
    return show(h("h1", {}, t("up.heading")), h("p", { class: "lead" }, t("up.sign_in")), signIn());
  }
  const out = h("div", {});
  const input = h("input", { type: "file", accept: ".zip,application/zip", hidden: true });
  const drop = h("div", { class: "drop", onclick: () => input.click() },
    h("h2", { style: "margin:0" }, t("up.drop")), h("p", { class: "muted" }, t("up.pick")));
  const send = async (file) => {
    if (!file) return;
    out.replaceChildren(h("div", { class: "note" }, t("up.checking", { file: file.name })));
    try {
      const r = await api("/api/versions", { method: "POST", headers: { "content-type": "application/zip" }, body: file });
      out.replaceChildren(h("div", { class: "note" },
        r.status === "approved" ? t("up.published", { name: r.name, version: r.version }) : t("up.review", { name: r.name, version: r.version }),
        " ", h("a", { href: `#/r/${r.name}` }, t("up.see"))));
    } catch (e) {
      out.replaceChildren(h("div", { class: "note err" }, e.message, e.body && e.body.problems && h("ul", { class: "problems" }, ...e.body.problems.map((p) => h("li", {}, p)))));
    }
  };
  input.addEventListener("change", () => send(input.files[0]));
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); send(e.dataTransfer.files[0]); });
  show(
    h("h1", {}, t("up.heading")),
    h("p", { class: "lead" }, t("up.lead"), " ",
      h("a", { href: "https://github.com/VI-MP/resources/blob/main/docs/FORMAT.md", target: "_blank", rel: "noopener" }, t("up.format")), "."),
    h("div", { class: "note warn" }, t("up.warn")),
    drop, input, out,
  );
}

// ---- my resources -----------------------------------------------------------------------------------------
async function mine() {
  if (!me.user) return show(h("p", {}, t("mine.sign_in")));
  let d;
  try { d = await api("/api/mine"); } catch (e) { return show(error(e)); }
  show(
    h("h1", {}, t("mine.heading")),
    h("div", { class: "row", style: "margin-bottom:20px" }, h("a", { class: "btn", href: "#/upload" }, t("mine.publish"))),
    ...(d.resources.length ? d.resources.map((r) => h("div", { class: "panel", style: "margin-bottom:14px" },
      h("div", { class: "row" }, h("a", { href: `#/r/${r.name}` }, h("b", {}, r.title)), kindTag(r.kind), r.official && h("span", { class: "tag official" }, t("tag.official")),
        h("a", { class: "btn ghost small", href: `#/edit/${r.name}` }, t("res.edit")),
        r.hidden && h("span", { class: "tag rejected" }, t("mine.hidden"))),
      h("table", { style: "margin-top:10px" }, ...r.versions.map((v) => h("tr", {}, h("td", {}, v.version), h("td", {}, statusTag(v.status)),
        h("td", { class: "muted" }, v.reason || ""), h("td", {}, when(v.createdAt))))))) : [h("div", { class: "empty" }, t("mine.empty"))]),
  );
}

// ---- review (admins) --------------------------------------------------------------------------------------
async function admin() {
  if (!me.admin) return show(h("p", {}, t("adm.only")));
  let d, all;
  try { [d, all] = await Promise.all([api("/api/admin/queue"), api("/api/admin/all")]); } catch (e) { return show(error(e)); }
  const review = async (v, approve) => {
    let reason = "";
    if (!approve) { reason = prompt(t("res.reject_why", { name: v.name, version: v.version })); if (!reason) return; }
    try { await post("/api/admin/review", { name: v.name, version: v.version, approve, reason }); admin(); } catch (e) { alert(e.message); }
  };
  show(
    h("h1", {}, t("res.admin")),
    h("p", { class: "lead" }, t("adm.lead")),
    head(t("adm.waiting", { n: d.pending.length })),
    ...(d.pending.length ? d.pending.map((v) => h("div", { class: "panel", style: "margin-bottom:14px" },
      h("div", { class: "row" }, h("b", {}, `${v.title} ${v.version}`), kindTag(v.kind), h("span", { class: "muted" }, t("adm.by", { who: v.uploader, date: when(v.createdAt) }))),
      h("p", {}, v.meta.summary),
      h("p", { class: "muted" }, tn("adm.files", v.files, { size: size(v.unpacked) }), v.dependencies.length ? t("adm.needs", { list: v.dependencies.join(", ") }) : ""),
      h("div", { class: "row" },
        h("a", { class: "btn ghost", href: v.url }, t("adm.download")),
        h("button", { class: "ok", onclick: () => review(v, true) }, t("res.approve")),
        h("button", { class: "bad", onclick: () => review(v, false) }, t("res.reject"))))) : [h("p", { class: "muted" }, t("adm.nothing"))]),
    head(t("adm.reports", { n: d.reports.length })),
    ...(d.reports.length ? d.reports.map((p) => h("div", { class: "panel", style: "margin-bottom:10px" },
      h("div", { class: "row" }, h("a", { href: `#/r/${p.name}` }, h("b", {}, `${p.name} ${p.version}`)), h("span", { class: "muted" }, t("adm.from", { who: p.user, date: when(p.createdAt) }))),
      h("p", {}, p.reason),
      h("div", { class: "row" },
        h("button", { class: "bad", onclick: async () => { await post("/api/admin/resource", { name: p.name, hidden: true }); await post("/api/admin/report", { id: p.id }); admin(); } }, t("adm.hide")),
        h("button", { class: "ghost", onclick: async () => { await post("/api/admin/report", { id: p.id }); admin(); } }, t("adm.dismiss"))))) : [h("p", { class: "muted" }, t("adm.no_reports"))]),
    head(t("adm.all", { n: all.resources.length })),
    h("div", { class: "tablewrap" }, h("table", {},
      h("tr", {}, h("th", {}, t("adm.resource")), h("th", {}, t("res.owner")), h("th", {}, t("adm.latest")), h("th", {}, t("res.versions")), h("th", {}, t("res.downloads")), h("th", {}, t("tag.official")), h("th", {}, t("tag.hidden")), h("th", {}, "")),
      ...all.resources.map((r) => h("tr", {},
        h("td", {}, h("a", { href: `#/r/${r.name}` }, h("b", {}, r.title)), h("div", { class: "mono muted" }, r.name), kindTag(r.kind)),
        h("td", {}, r.owner),
        h("td", {}, r.latest || h("span", { class: "muted" }, t("adm.none"))),
        h("td", {}, String(r.versions), r.pending ? h("span", { class: "tag pending", style: "margin-left:6px" }, t("adm.pending", { n: r.pending })) : ""),
        h("td", {}, String(r.downloads)),
        h("td", {}, toggle("", r.official, (on) => setFlags(r.name, { official: on }))),
        h("td", {}, toggle("", r.hidden, (on) => setFlags(r.name, { hidden: on }))),
        h("td", {}, h("a", { class: "btn ghost small", href: `#/edit/${r.name}` }, t("adm.edit"))))))),
    head(t("adm.players", { n: all.users.length })),
    h("div", { class: "tablewrap" }, h("table", {},
      h("tr", {}, h("th", {}, t("res.name")), h("th", {}, t("adm.id")), h("th", {}, t("adm.resources")), h("th", {}, t("adm.since")), h("th", {}, t("adm.banned"))),
      ...all.users.map((u) => h("tr", {},
        h("td", {}, h("b", {}, u.name), u.admin && h("span", { class: "tag official", style: "margin-left:8px" }, t("res.admin"))),
        h("td", { class: "mono" }, u.id), h("td", {}, String(u.resources)), h("td", {}, when(u.createdAt)),
        h("td", {}, u.admin || u.id === "vimp:official" ? h("span", { class: "muted" }, "-")
          : toggle("", u.banned, (on) => post("/api/admin/ban", { user: u.id, banned: on }))))))),
  );
}

// ---- routing ----------------------------------------------------------------------------------------------
function route() {
  const parts = location.hash.replace(/^#\/?/, "").split("/");
  for (const a of document.querySelectorAll("#nav a")) a.classList.toggle("on", a.dataset.route === (parts[0] === "r" ? "" : parts[0]));
  if (parts[0] === "r" && parts[1]) return resource(decodeURIComponent(parts[1]));
  if (parts[0] === "edit" && parts[1]) return edit(decodeURIComponent(parts[1]));
  if (parts[0] === "upload") return upload();
  if (parts[0] === "mine") return mine();
  if (parts[0] === "admin") return admin();
  return browse();
}
window.addEventListener("hashchange", route);
ready.then(loadMe).then(route);
