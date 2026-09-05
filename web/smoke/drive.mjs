// Browser-driven smoke for the Nodal UI: logs in, measures the map (marker
// placement vs projection, rendered lanes/arcs, endpoint dots), and walks
// every operator flow: the review the log opens with (a wrong-batch commit
// refused, then the commit), focus on a shipment, an A→B delivery's timeline
// and road legs, single solve + commit, registering a delivery through the
// form (with the place search answered by a canned intercept), plan all →
// discard → commit, the network dialogs, facility disruption + ending it, 3D,
// every sheet view, what-if, history replay. It screenshots each step. It also
// walks the closure story the world ships with (§7.9): cargo a closure trapped
// (worklist mark, detail banner, the hub on the map), the dwells a journey
// books on the way and the staging reservations they hold, a closure of its
// own that traps cargo live, and the cancel that clears it.
// Exits 1 if any check fails. Needs the API (with planned shipments) and the
// dev server up; see smoke/README.md.
//
//   NODAL_API_TOKEN=<token> npm run smoke [-- outDir width height dpr baseUrl]

import { chromium } from "playwright";

import { VET_KINDS, VET_SAYS, vetFindings } from "./vet.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [, , outArg, widthArg, heightArg, dprArg, urlArg] = process.argv;
const SMOKE_DIR = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(SMOKE_DIR, outArg || "out");
const WIDTH = Number(widthArg || 1920);
const HEIGHT = Number(heightArg || 1080);
const DPR = Number(dprArg || 1);
const URL_ = urlArg || process.env.NODAL_UI_URL || "http://localhost:5173/";
const TOKEN = process.env.NODAL_API_TOKEN ?? "";

fs.mkdirSync(OUT, { recursive: true });
const report = { console: [], pageErrors: [], failedRequests: [], steps: [], problems: [] };

function note(step, data) {
  report.steps.push({ step, ...data });
  console.log(`## ${step}`, JSON.stringify(data));
}
function problem(text) {
  report.problems.push(text);
  console.log(`!! PROBLEM: ${text}`);
}
async function shot(page, name) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
}

const ARC_LAYERS = [
  "arcs-booked",
  "arcs-planned",
  "arcs-alt",
  "arcs-selected",
  "arcs-road",
  "arcs-road-estimated",
];

// Facility markers only. Endpoint dots (the businesses at the ends of the
// network) and origin diamonds are .map-node too, and neither carries a
// .node-box or a .node-label — every hub query must exclude both.
const HUB = ".map-node:not(.origin-node):not(.endpoint-node)";

async function mapDiagnostics(page) {
  return page.evaluate(
    ({ ARC_LAYERS, HUB }) => {
      const map = window.__nodalMap;
      if (!map) return { error: "no __nodalMap (dev build only)" };
      const rendered = (layers) =>
        map.queryRenderedFeatures({ layers: layers.filter((l) => map.getLayer(l)) }).length;
      const arcs = {};
      for (const l of ARC_LAYERS) arcs[l] = rendered([l]);
      return {
        zoom: Number(map.getZoom().toFixed(2)),
        pitch: Math.round(map.getPitch()),
        rendered: {
          lanes: rendered(["lanes-road", "lanes-sea", "lanes-air"]),
          arcs,
          // Both road layers are the same grade: real geometry when the
          // provider answered, the dashed estimate until it does.
          road: arcs["arcs-road"] + arcs["arcs-road-estimated"],
          zones: rendered(["zone-capacity", "zone-occupancy"]),
        },
        markerCount: document.querySelectorAll(".maplibregl-marker").length,
        hubCount: document.querySelectorAll(HUB).length,
        dotCount: document.querySelectorAll(".map-node.endpoint-node").length,
        customerDots: document.querySelectorAll(".map-node.customer-node").length,
      };
    },
    { ARC_LAYERS, HUB },
  );
}

async function markerDeviation(page, facilities) {
  return page.evaluate((facilities) => {
    const map = window.__nodalMap;
    const crect = map.getContainer().getBoundingClientRect();
    const worldPx = 512 * Math.pow(2, map.getZoom());
    const out = [];
    for (const f of facilities) {
      const el = [...document.querySelectorAll(".maplibregl-marker")].find((m) => {
        const label = m.querySelector(".node-label");
        return label && label.textContent.trim() === f.id;
      });
      if (!el) continue; // hidden by focus, or not in this world
      const br = el.querySelector(".node-box").getBoundingClientRect();
      const p = map.project([f.lon, f.lat]);
      // Markers sit on the world copy nearest the viewport centre; project()
      // may answer for another copy — compare modulo one world width.
      let dx = br.left + br.width / 2 - crect.left - p.x;
      dx = ((dx % worldPx) + worldPx) % worldPx;
      if (dx > worldPx / 2) dx -= worldPx;
      out.push({
        id: f.id,
        dx: Math.round(dx),
        dy: Math.round(br.top + br.height / 2 - crect.top - p.y),
        position: getComputedStyle(el).position,
      });
    }
    return {
      measured: out.length,
      maxDev: Math.max(0, ...out.map((o) => Math.max(Math.abs(o.dx), Math.abs(o.dy)))),
      nonAbsolute: out.filter((o) => o.position !== "absolute").length,
    };
  }, facilities);
}

/* Hubs a fit failed to frame: outside the map canvas (the strip the panels
   leave free), under a panel laid over it, or under one of the cards that
   float on the map. A fit's whole job is to put the network in clear view, so
   each is a defect. MapLibre draws the world more than once when the canvas is
   wider than one world, and a marker can end up on a copy the fit did not
   frame. */
async function hubsOutOfSight(page) {
  return page.evaluate((hubSelector) => {
    const canvas = document.querySelector(".map-canvas").getBoundingClientRect();
    const rects = (selector) =>
      [...document.querySelectorAll(selector)].map((el) => el.getBoundingClientRect());
    const panels = rects(".lp, .rp");
    const cards = rects(".float");
    const covers = (list, r) =>
      list.some((p) => r.left < p.right && r.right > p.left && r.top < p.bottom && r.bottom > p.top);
    const out = { underPanel: [], underCard: [], offCanvas: [] };
    for (const m of document.querySelectorAll(hubSelector)) {
      const r = m.querySelector(".node-box").getBoundingClientRect();
      const id = m.querySelector(".node-label").textContent;
      if (covers(panels, r)) out.underPanel.push(id);
      if (covers(cards, r)) out.underCard.push(id);
      if (r.left < canvas.left || r.right > canvas.right || r.top < canvas.top || r.bottom > canvas.bottom) {
        out.offCanvas.push(id);
      }
    }
    return out;
  }, HUB);
}

async function waitForMapIdle(page, timeout = 30000) {
  await page.waitForFunction(() => window.__nodalMap && window.__nodalMap.loaded(), null, {
    timeout,
  });
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        window.__nodalMap.once("idle", resolve);
        setTimeout(resolve, 6000);
      }),
  );
}

/* Busy is one flag for every command: while it is set the plan's Discard is
   disabled, and with no plan up New shipment is. History is read-only, so
   nothing is ever busy there. */
async function waitNotBusy(page) {
  await page.waitForFunction(
    () => {
      if (document.querySelector(".replaybar")) return true;
      const discard = document.querySelector(".lp .plan .btn:not(.primary)");
      if (discard) return !discard.disabled;
      const add = document.querySelector(".top-right .btn");
      return !add || !add.disabled;
    },
    null,
    { timeout: 180000 },
  );
}

/* The timeline's leg rows on screen, checked against the record the API
   served. The engine leaves lane_id null on exactly the two road miles at the
   ends of a journey, so THAT — never the leg's index — decides which row reads
   first mile or last mile; a lane leg is named by its mode, road lanes
   included. Only call this for a shipment whose decision is in the log. */
async function itineraryLabels(page, shipmentId) {
  const body = await page.evaluate(async (id) => {
    const token = sessionStorage.getItem("nodal-token");
    const r = await fetch(`/api/decisions/${encodeURIComponent(id)}`, {
      headers: token ? { Authorization: "Bearer " + token } : {},
    });
    return r.ok ? r.json() : null;
  }, shipmentId);
  const legs = body?.record?.chosen?.itinerary?.legs;
  if (!legs) return { error: "the record carries no itinerary" };
  const expected = legs.map((leg, i) =>
    leg.lane_id !== null
      ? leg.kind.charAt(0).toUpperCase() + leg.kind.slice(1)
      : i === legs.length - 1
        ? "Road, last mile"
        : "Road, first mile",
  );
  const shown = await page.$$eval(".rp .tl .leg", (all) =>
    all.map((leg) => leg.textContent.split(" · ")[0].trim()),
  );
  const laneLegsMislabelled = legs
    .map((leg, i) => ({ leg, i }))
    .filter(({ leg, i }) => leg.lane_id !== null && / mile$/.test(shown[i] ?? ""))
    .map(({ leg, i }) => `${shown[i]} on lane ${leg.lane_id} (${leg.from_label} → ${leg.to_label})`);
  return { expected, shown, laneLegsMislabelled };
}

/* Table cells whose content is wider than the cell that holds it: that is a
   column painting over the one beside it, which is what a dense table does
   when the panel is too narrow for it and nothing lets it scroll. */
async function overflowingCells(page, selector) {
  return page.$$eval(selector, (cells) =>
    cells
      .filter((td) => td.scrollWidth > td.clientWidth + 1)
      .map((td) => `${td.textContent.trim().slice(0, 40)} (${td.scrollWidth}>${td.clientWidth})`),
  );
}

async function vetPanel(page, selector, label, options = {}) {
  const findings = await vetFindings(page, selector, options);

  if (findings.missing) {
    problem(`vet ${label}: ${selector} is not on screen to vet`);
    return findings;
  }
  const summary = { elements: findings.counted };
  for (const kind of VET_KINDS) if (findings[kind].length) summary[kind] = findings[kind];
  note(`vet · ${label}`, summary);
  for (const kind of VET_KINDS) {
    const hits = [...new Set(findings[kind])];
    if (!hits.length) continue;
    problem(
      `vet ${label}: ${hits.length} ${VET_SAYS[kind]} — ${hits.slice(0, 4).join(" | ")}` +
        (hits.length > 4 ? ` | +${hits.length - 4} more` : ""),
    );
  }
  return findings;
}

/* One line per road mile, in every state.

   A delivery's first and last mile are ROAD legs. The lane trace therefore has
   to begin at the facility the goods ENTER the network at and end at the one
   they leave it from — if it starts at the customer's own origin instead, that
   mile is drawn twice: once as the fetched road polyline and once as a straight
   shortcut underneath it, two paths between the same two points.

   Measured two ways, because either alone can pass while the screen is wrong:
     structure — no lane-grade arc (booked/selected/planned) may begin at the
                 shipment's origin or end at its customer when a road mile
                 covers that segment, and each covered mile is drawn by exactly
                 one road feature;
     pixels    — midway along each mile the map must render a road layer and no
                 lane layer, which is what "two lines" actually looks like. */
async function roadMileArcs(page, shipmentId) {
  return page.evaluate(async (id) => {
    const map = window.__nodalMap;
    const arcs = window.__nodalArcs ?? [];
    const token = sessionStorage.getItem("nodal-token");
    const body = await (
      await fetch("/api/map", { headers: token ? { Authorization: "Bearer " + token } : {} })
    ).json();
    const shipment = body.shipments.find((s) => s.id === id);
    if (!shipment?.destination || !shipment.destination_point) return { error: `${id} is not a booked delivery` };
    const facility = new Map(body.facilities.map((f) => [f.id, f]));
    const lane = new Map(body.lanes.map((l) => [l.id, l]));
    const booking = shipment.destination;
    const at = (f) => [f.lon, f.lat];
    const origin = shipment.origin_facility_id
      ? at(facility.get(shipment.origin_facility_id))
      : [shipment.origin_lon, shipment.origin_lat];
    const firstLane = booking.route.length ? lane.get(booking.route[0]) : null;
    const entry = at(firstLane ? facility.get(firstLane.from) : facility.get(booking.facility_id));
    const exit = at(
      booking.exit_facility_id ? facility.get(booking.exit_facility_id) : facility.get(booking.facility_id),
    );
    const customer = [shipment.destination_point.lon, shipment.destination_point.lat];
    // Longitudes may be unwrapped onto another world copy: compare modulo 360.
    const same = (a, b) => {
      let dLon = (a[0] - b[0]) % 360;
      if (dLon > 180) dLon -= 360;
      if (dLon < -180) dLon += 360;
      return Math.abs(dLon) < 0.02 && Math.abs(a[1] - b[1]) < 0.02;
    };
    // This shipment's own arcs only: every feature carries the id it belongs
    // to, so a neighbour's route sharing a loading dock cannot read as a
    // duplicate of this one's.
    const mine = arcs.filter((f) => f.properties.shipment === id);
    const LANE_GRADES = ["booked", "selected", "planned"];
    const laneArcs = mine.filter((f) => LANE_GRADES.includes(f.properties.grade));
    const roadArcs = mine.filter((f) => f.properties.grade === "road");
    const ends = (f) => {
      const c = f.geometry.coordinates;
      return [c[0], c[c.length - 1]];
    };
    const miles = [];
    for (const [what, from, to] of [
      ["first mile", origin, entry],
      ["last mile", exit, customer],
    ]) {
      if (same(from, to)) continue; // nothing to drive: the origin IS the entry
      const drawnBy = roadArcs.filter((f) => {
        const [a, b] = ends(f);
        return (same(a, from) && same(b, to)) || (same(a, to) && same(b, from));
      });
      const doubled = laneArcs.filter((f) => {
        const [a, b] = ends(f);
        return same(a, from) || same(b, from) || same(a, to) || same(b, to);
      });
      // Midway along the STRAIGHT line between the two ends. A duplicate is
      // straight by construction, so it always passes through here — while
      // real road geometry usually does not, which is why what is asserted at
      // this point is the ABSENCE of a lane-grade line, never the presence of
      // the road one (the road mile's own feature is counted structurally).
      const mid = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
      const point = map.project(mid);
      const layers = ["arcs-road", "arcs-road-estimated", "arcs-selected", "arcs-booked", "arcs-planned"].filter(
        (l) => map.getLayer(l),
      );
      const canvas = map.getContainer().getBoundingClientRect();
      const a = map.project(from);
      const b = map.project(to);
      // A mile only a few pixels long has no "midway": its own ends — where the
      // lane trace legitimately begins — are inside the query box.
      const mileLengthPx = Math.round(Math.hypot(a.x - b.x, a.y - b.y));
      const onScreen =
        mileLengthPx > 40 &&
        point.x > 6 &&
        point.y > 6 &&
        point.x < canvas.width - 6 &&
        point.y < canvas.height - 6;
      const box = [
        [point.x - 4, point.y - 4],
        [point.x + 4, point.y + 4],
      ];
      const rendered = onScreen
        ? [...new Set(map.queryRenderedFeatures(box, { layers }).map((f) => f.layer.id))]
        : null;
      miles.push({
        what,
        onScreen,
        mileLengthPx,
        roadFeatures: drawnBy.length,
        // A lane arc ENDING at the entry (or starting at the exit) is the trace
        // doing its job; one touching the ORIGIN or the CUSTOMER is the mile
        // drawn a second time.
        laneArcsAtMileEnds: doubled
          .filter((f) => {
            const [a, b] = ends(f);
            const outer = what === "first mile" ? from : to;
            return same(a, outer) || same(b, outer);
          })
          .map((f) => f.properties.grade),
        renderedMidway: rendered,
      });
    }
    return { id, miles, arcs: arcs.length };
  }, shipmentId);
}

/* One segment of a journey, one line. A committed shipment's decision record
   IS its booking, and a reviewed one's draft IS its plan, so tracing the record
   on top of either lays a second byte-identical line along the same segment:
   the selected halo (line-opacity 0.22) composites to ~0.39 where they overlap,
   and one half of a journey reads heavier than the other for no reason the
   operator can see. Asked twice — structurally, of the arcs exactly as drawn,
   and of what the map renders at each segment's own midpoint. */
async function stackedTraces(page, shipmentId, grade = "selected") {
  return page.evaluate(
    ({ id, grade }) => {
      const map = window.__nodalMap;
      const arcs = (window.__nodalArcs ?? []).filter(
        (f) => f.properties.shipment === id && f.properties.grade === grade,
      );
      const layers = (grade === "selected" ? ["arcs-selected", "arcs-selected-halo"] : ["arcs-planned"])
        .filter((l) => map.getLayer(l));
      const canvas = map.getCanvas();
      const seen = new Map();
      for (const f of arcs) {
        const key = JSON.stringify(f.geometry.coordinates);
        seen.set(key, (seen.get(key) ?? 0) + 1);
      }
      // Halfway ALONG the line, not its middle vertex: for a two-point trace
      // the middle vertex is an end, which the next leg of the same journey
      // legitimately starts from — a midpoint has to be a point only this line
      // passes through.
      const midpoint = (c) => {
        const upto = [];
        let total = 0;
        for (let i = 1; i < c.length; i += 1) {
          total += Math.hypot(c[i][0] - c[i - 1][0], c[i][1] - c[i - 1][1]);
          upto.push(total);
        }
        if (total === 0) return c[0];
        for (let i = 0; i < upto.length; i += 1) {
          if (upto[i] < total / 2) continue;
          const before = i === 0 ? 0 : upto[i - 1];
          const t = upto[i] === before ? 0 : (total / 2 - before) / (upto[i] - before);
          return [
            c[i][0] + (c[i + 1][0] - c[i][0]) * t,
            c[i][1] + (c[i + 1][1] - c[i][1]) * t,
          ];
        }
        return c[c.length - 1];
      };
      const segments = arcs.map((f, index) => {
        const c = f.geometry.coordinates;
        const mid = midpoint(c);
        const p = map.project(mid);
        const box = [
          [p.x - 3, p.y - 3],
          [p.x + 3, p.y + 3],
        ];
        const rendered = {};
        for (const layer of layers) {
          rendered[layer] = map
            .queryRenderedFeatures(box, { layers: [layer] })
            .filter((r) => r.properties.shipment === id).length;
        }
        return {
          index,
          points: c.length,
          onScreen:
            p.x > 6 && p.y > 6 && p.x < canvas.clientWidth - 6 && p.y < canvas.clientHeight - 6,
          rendered,
        };
      });
      return {
        features: arcs.length,
        identical: [...seen.values()].filter((n) => n > 1).length,
        segments,
      };
    },
    { id: shipmentId, grade },
  );
}

/* The map's OWN controls — the FIT / 3D stack and MapLibre's navigation under
   it — are controls like any other, and the same rule holds for them: a click
   at the control's centre must reach the control. They live outside every
   panel, so `vetPanel`'s occlusion rule cannot reach them; this asks the same
   question directly, of each control's own centre, and names what it found so
   a failure says where to go and look. */
async function mapControlsCovered(page) {
  return page.evaluate(() => {
    const out = [];
    const label = (el) =>
      (el.textContent || el.getAttribute("title") || el.className).trim().slice(0, 24);
    for (const selector of [".map-controls button", ".maplibregl-ctrl-bottom-right button"]) {
      for (const el of document.querySelectorAll(selector)) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        // Unclickable for reasons of its own comes first: a control with
        // pointer-events:none is invisible to the hit test, so something
        // BEHIND it answers — its own container, usually, which a
        // `hit.contains(el)` test would have read as "the control answered".
        // A disabled control fails the same rule: the click goes nowhere.
        if (getComputedStyle(el).pointerEvents === "none") {
          out.push({ control: label(el), at: [Math.round(r.left), Math.round(r.top)], why: "unclickable (pointer-events: none)" });
          continue;
        }
        if (el.disabled) {
          out.push({ control: label(el), at: [Math.round(r.left), Math.round(r.top)], why: "disabled" });
          continue;
        }
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        // The control itself, or a child of it (its label, its icon), IS the
        // control answering. An ancestor answering is not: that click lands on
        // the container, not on the button.
        if (hit && (hit === el || el.contains(hit))) continue;
        const owner = hit ? hit.closest(".lp, .rp, .sheet, .modal, .toast, .top") : null;
        const on = owner ?? hit;
        out.push({
          control: label(el),
          at: [Math.round(r.left), Math.round(r.top)],
          why: on ? `behind ${on.className || on.tagName}` : "at a point nothing answers",
        });
      }
    }
    return out;
  });
}

/** Panel widths in CSS px, from the root's variables. */
async function geometry(page) {
  return page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    return { lp: parseFloat(root.getPropertyValue("--lp")), rp: parseFloat(root.getPropertyValue("--rp")) };
  });
}

/* MapLibre's attribution is a legal notice: nothing may sit on top of it. */
async function attributionCovered(page) {
  return page.evaluate(() => {
    const attrib = document.querySelector(".maplibregl-ctrl-attrib")?.getBoundingClientRect();
    if (!attrib || attrib.width === 0) return [];
    return [...document.querySelectorAll(".lp, .rp, .float")]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return attrib.left < r.right - 1 && attrib.right > r.left + 1 && attrib.top < r.bottom - 1 && attrib.bottom > r.top + 1;
      })
      .map((el) => el.className);
  });
}

const browser = await chromium.launch({
  headless: true,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const context = await browser.newContext({
  viewport: { width: WIDTH, height: HEIGHT },
  deviceScaleFactor: DPR,
});
const page = await context.newPage();
page.on("console", (msg) => {
  if (["error", "warning"].includes(msg.type())) {
    report.console.push({ type: msg.type(), text: msg.text().slice(0, 400) });
  }
});
page.on("pageerror", (err) => report.pageErrors.push(String(err).slice(0, 400)));
// The harness provokes three failures itself: the wrong-token 401, the
// synthetic disrupt 500, and the 409 a commit naming the wrong plan earns.
// Each is allowed only while its window is armed, so the same status on the
// same path outside that window still fails the run.
const armed = { login401: true, disrupt500: false, commit409: false };
page.on("response", (res) => {
  if (res.status() >= 400 && !res.url().includes("tile.openstreetmap.org")) {
    let requestPath = res.url();
    try {
      requestPath = new URL(res.url()).pathname;
    } catch {
      // A URL in some other shape: the path stays the whole string.
    }
    const provoked =
      (armed.login401 && requestPath === "/api/map" && res.status() === 401) ||
      (armed.disrupt500 && requestPath === "/api/commands/disrupt" && res.status() === 500) ||
      (armed.commit409 && requestPath === "/api/commands/optimize" && res.status() === 409);
    report.failedRequests.push({ url: res.url(), status: res.status(), provoked });
  }
});

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const hub = (id) =>
  page
    .locator(HUB)
    .filter({ has: page.locator(".node-label", { hasText: new RegExp(`^${id}$`) }) })
    .first();
const api = (pathname) =>
  page.evaluate(async (p) => {
    const token = sessionStorage.getItem("nodal-token");
    const r = await fetch(p, { headers: token ? { Authorization: "Bearer " + token } : {} });
    return r.json();
  }, pathname);
const text = (selector) =>
  page.$eval(selector, (el) => el.textContent.replace(/\s+/g, " ").trim()).catch(() => null);
const toastText = async () => (await text(".toast span")) ?? "";
const dismissToast = async () => {
  if (await page.$(".toast button")) await page.click(".toast button", { timeout: 2000 }).catch(() => {});
};
const navTo = async (label) => {
  await page.locator(".top .nav .tab", { hasText: label }).click();
  await page.waitForTimeout(400);
};
const fit = async () => {
  await page.click(".map-controls button:has-text('FIT')");
  await page.waitForTimeout(600);
};
/* A worklist or facility-table row, by the id in its first cell. */
const rowOf = (id) =>
  page
    .locator(".lp tr.row")
    .filter({ has: page.locator(".id", { hasText: new RegExp(`^${id}$`) }) })
    .first();
const showAll = async () => {
  const all = page.locator(".lp .head .tabs .tab", { hasText: /^All/ });
  if (await all.count()) await all.first().click();
};
/* Every worklist row's status mark, by shipment id. */
const worklistMarks = async () => {
  await showAll();
  return Object.fromEntries(
    await page.$$eval(".lp tr.row", (rows) =>
      rows.map((r) => [r.querySelector(".id")?.textContent.trim() ?? "", r.querySelector(".st")?.textContent.trim() ?? ""]),
    ),
  );
};
const selectedRowId = () => text(".lp tr.row.sel .id");
const detailId = () => text(".rp .d-top .m");
const detailMark = () => text(".rp .d-top .st");
const closeDetail = async () => {
  if (await page.$(".rp .d-top .x")) await page.click(".rp .d-top .x");
  await page.waitForTimeout(300);
};
/* Open a shipment's detail from its worklist row. Clicking the selected row
   deselects it, so a row already open is left alone. */
const selectRow = async (id) => {
  await showAll();
  const row = rowOf(id);
  await row.scrollIntoViewIfNeeded();
  if ((await detailId()) !== id) await row.click();
};
const openFacility = async (id) => {
  await navTo("Network");
  await page.locator(".lp .head .tabs .tab", { hasText: /^Facilities/ }).click();
  if ((await detailId()) !== id) {
    const row = rowOf(id);
    await row.scrollIntoViewIfNeeded();
    await row.click();
  }
  await page.waitForSelector(".rp .zone", { timeout: 15000 });
  await page.waitForTimeout(600);
};
/* A real click on a hub's square. A hub opens its facility in the Network
   view, so the id on the detail panel afterwards is what the click reached. */
const clickHub = async (id) => {
  const box = await hub(id).locator(".node-box").boundingBox({ timeout: 3000 }).catch(() => null);
  if (!box) return undefined;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(400);
  return detailId();
};
const backToShipments = async () => {
  await closeDetail();
  await navTo("Shipments");
};
/* Where the named hubs stand: on the map at all, how they are marked, and
   whether an operator can see them (inside the canvas, under no panel). */
const hubStates = (ids) =>
  page.evaluate(
    ([ids, hubSelector]) => {
      const canvas = document.querySelector(".map-canvas").getBoundingClientRect();
      const panels = [...document.querySelectorAll(".lp, .rp")].map((p) => p.getBoundingClientRect());
      return ids.map((id) => {
        const el = [...document.querySelectorAll(hubSelector)].find(
          (m) => m.querySelector(".node-label")?.textContent.trim() === id,
        );
        if (!el) return { id, present: false };
        const r = el.querySelector(".node-box").getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        return {
          id,
          present: true,
          classes: [...el.classList],
          inSight:
            cx > canvas.left &&
            cx < canvas.right &&
            cy > canvas.top &&
            cy < canvas.bottom &&
            !panels.some((p) => cx > p.left && cx < p.right && cy > p.top && cy < p.bottom),
        };
      });
    },
    [ids, HUB],
  );
/* Whether a click at an element's centre reaches it, or what answers instead. */
const clearAt = (selector) =>
  page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return "not on screen";
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return el.contains(hit) ? "clear" : hit?.className || "?";
  }, selector);
/* The open shipment's timeline: the role tag on each stop row, and the kind
   each leg row starts with. */
const timelineTags = () =>
  page.$$eval(".rp .tl .ttl .micro", (all) => all.map((tag) => tag.textContent.trim()));
const timelineLegs = () =>
  page.$$eval(".rp .tl .leg", (all) => all.map((leg) => leg.textContent.split(" · ")[0].trim()));
/* The timeline and the map tell one journey: every road mile the open
   shipment's timeline lists is a road line the map draws for it. */
const roadMilesDrawn = async (id) => {
  const listed = (await timelineLegs()).filter((leg) => / mile$/.test(leg)).length;
  const drawn = await page.evaluate(
    (shipment) =>
      (window.__nodalArcs ?? []).filter(
        (f) => f.properties.shipment === shipment && f.properties.grade === "road",
      ).length,
    id,
  );
  return { listed, drawn };
};
/* A field of a dialog or sheet form, by the label above it. */
const field = (label) =>
  page
    .locator(".modal label.f, .sheet label.f")
    .filter({ has: page.locator(".micro", { hasText: new RegExp(`^${label}$`) }) })
    .locator("input, select");
const openNewShipment = async () => {
  await page.click(".top-right .btn");
  await page.waitForSelector(".modal", { timeout: 10000 });
};
const register = async () => {
  await page.click(".modal .actions .btn.primary");
  await waitNotBusy(page);
  await page.waitForTimeout(2500);
};
const cancelOpenShipment = async () => {
  await page.click(".rp .actions button:has-text('Cancel shipment')");
  await page.click(".rp .actions button:has-text('Confirm cancel?')");
  await waitNotBusy(page);
  await page.waitForTimeout(2000);
};
/* An unbooked shipment registered through the New shipment form, from a
   COORDINATE origin. Cargo standing inside a hub can legitimately be solved to
   the hub it already stands in, and then there is no route to draw — a
   coordinate origin always travels, so every flow that asks what the map DREW
   has something to look at. Leaves the worklist as it found it (nothing
   selected). */
const registerUnbookedShipment = async (label, lat, lon) => {
  await openNewShipment();
  await field("From").selectOption("coords");
  await field("Origin label").fill(label);
  await field("Origin latitude").fill(String(lat));
  await field("Origin longitude").fill(String(lon));
  await register();
  const id = await selectedRowId();
  await closeDetail();
  return id;
};

try {
  await page.goto(URL_, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("input[type=password]", { timeout: 30000 });
  await shot(page, "00-login");
  await vetPanel(page, ".login-card", "connect · nothing entered");
  if (TOKEN) {
    // A wrong token must be refused at the door.
    await page.fill("input[type=password]", "wrong-token");
    await page.click(".login-card .btn.primary");
    await page.waitForTimeout(1200);
    const loginErr = await text(".login-card .problem");
    note("wrong-token", { error: loginErr });
    if (!loginErr) problem("wrong token did not surface an error on the connect screen");
    await vetPanel(page, ".login-card", "connect · wrong token refused");
  }
  await page.fill("input[type=password]", TOKEN);
  await page.click(".login-card .btn.primary");
  await page.waitForSelector(".lp tr.row", { timeout: 30000 });
  armed.login401 = false; // logged in: any later 401 is a real defect
  await waitForMapIdle(page);
  await page.waitForTimeout(1500);
  // The dev server must actually proxy /api: a lost proxy answers the SPA's
  // own index.html with a 200 — which the app must refuse, and which this
  // run must name instead of dying on a JSON parse.
  const apiContentType = await page.evaluate(async () => {
    const token = sessionStorage.getItem("nodal-token");
    const r = await fetch("/api/map", { headers: token ? { Authorization: "Bearer " + token } : {} });
    return `${r.status} ${r.headers.get("content-type") || ""}`;
  });
  note("api-proxy", { apiContentType });
  if (!/application\/json/.test(apiContentType)) {
    throw new Error(`the dev server is not proxying /api to Nodal (got ${apiContentType}) — restart it`);
  }
  const world = await api("/api/map");
  note("loaded", {
    facilities: world.facilities.length,
    shipments: world.shipments.length,
    geo: await geometry(page),
  });
  // The flows commit plans and register network objects, so a world that has
  // already been driven gives null-click fatals and false problems. Fail fast
  // with the remedy instead.
  if (!world.shipments.some((s) => s.status === "planned") || world.facilities.some((f) => f.id.startsWith("FAC-API-"))) {
    throw new Error(
      "stale world: this DB was already driven (no planned shipments, or smoke-made facilities present) — rebuild it with scripts/make_global_demo.py and restart the API before running the smoke",
    );
  }
  const facilityName = (id) => world.facilities.find((f) => f.id === id)?.name ?? id;
  if (await page.$(".rp")) problem("a detail panel is open with nothing selected");
  await vetPanel(page, ".top", "top bar · at load");
  if (await page.$(".float.attn")) await vetPanel(page, ".float.attn", "attention card · at load");

  // -- the review the log opens with (§7.5) ---------------------------------
  // A dry run DRAFTS its proposal into the log, so a plan outlives the browser
  // that made it: the demo world ends with one pending, and the app has to
  // open IN review — the same review, with the same records, that whoever
  // planned it was looking at. A reload must land back in it.
  const pending = world.pending_plan;
  // What the pending plan could not place. Committing it books everything
  // else, so these are exactly the shipments still unbooked afterwards — and
  // exactly the ones a later single solve must not pick.
  let unplacedByPlan = [];
  note("pending-plan-at-load", {
    pending: pending && {
      batch_id: pending.batch_id,
      based_on_seq: pending.based_on_seq,
      head: pending.head,
      assigned: pending.assigned,
      unassigned: pending.unassigned,
      rows: Object.keys(pending.decisions).length,
    },
  });
  if (!pending) {
    problem("the world serves no pending plan: the plan-review flow is untested");
  } else {
    const planState = async (label) => {
      const state = await page.evaluate(() => ({
        commitLabel: document.querySelector(".lp .plan .btn.primary")?.textContent.trim() ?? null,
        hasDiscard: [...document.querySelectorAll(".lp .plan .btn")].some(
          (b) => b.textContent.trim() === "Discard",
        ),
        summary: document.querySelector(".lp .plan .txt")?.textContent.replace(/\s+/g, " ").trim() ?? null,
        proposedRows: [...document.querySelectorAll(".lp tr.row .st")].filter(
          (mark) => mark.textContent.trim() === "Proposed",
        ).length,
        newShipmentBlocked: document.querySelector(".top-right .btn")?.disabled ?? null,
      }));
      const arcs = (await mapDiagnostics(page)).rendered.arcs["arcs-planned"];
      note(`plan-review · ${label}`, { ...state, plannedArcs: arcs });
      return { ...state, plannedArcs: arcs };
    };
    await page.waitForSelector(".lp .plan", { timeout: 20000 }).catch(() => null);
    const review = await planState("at load");
    const planTotal = pending.assigned + pending.unassigned;
    const expectLabel = `Commit ${pending.assigned} bookings`;
    if (review.commitLabel !== expectLabel) {
      problem(`the app did not open in plan review: the action reads "${review.commitLabel}", expected "${expectLabel}"`);
    }
    if (!review.hasDiscard) problem("plan review offers no Discard");
    if (review.proposedRows < pending.assigned) {
      problem(`${review.proposedRows} rows show where the pending plan sends them, for ${pending.assigned} assigned`);
    }
    if (!review.plannedArcs) problem("the pending plan draws no planned arcs on the map");
    if (!review.summary?.includes(pending.batch_id) || !review.summary.includes(`${pending.assigned} of ${planTotal}`)) {
      problem(`the plan bar does not state ${pending.batch_id} at ${pending.assigned} of ${planTotal}: ${review.summary}`);
    }
    // Nothing else may be registered under a plan that is waiting on a decision.
    if (!review.newShipmentBlocked) problem("New shipment stays enabled while a plan is under review");
    // A shipment the draft could not place says WHY on its own row — the cause
    // the record gives, not just that there was one.
    const unplaceable = Object.entries(pending.decisions).filter(([, d]) => d.facility_id === null);
    unplacedByPlan = unplaceable.map(([sid]) => sid);
    note("plan-review-unassigned", { unplaceable: unplaceable.map(([sid, d]) => `${sid}: ${d.unassigned_reasons.join("/")}`) });
    if (!unplaceable.length) problem("the pending plan places everything: the unassignable row is untested");
    for (const [sid, decision] of unplaceable) {
      const row = rowOf(sid);
      await row.scrollIntoViewIfNeeded();
      const rowText = ((await row.textContent()) ?? "").replace(/\s+/g, " ");
      const cause = ((await row.locator(".c-route .sub").first().textContent().catch(() => "")) ?? "").trim();
      note("plan-review-row", { sid, reasons: decision.unassigned_reasons, cause, text: rowText.slice(0, 160) });
      if (!/No feasible route/.test(rowText)) problem(`${sid} is unassignable in the pending plan but its row does not say so: ${rowText.slice(0, 140)}`);
      if (decision.unassigned_reasons.length && (!cause || /every facility ruled out/.test(cause))) {
        problem(`${sid}'s row does not name why the plan could not place it (${decision.unassigned_reasons.join(", ")}): ${rowText.slice(0, 140)}`);
      }
    }
    // Selecting a row in review shows the DRAFT decision, not a stale booking.
    const firstAssigned = Object.entries(pending.decisions).find(([, d]) => d.facility_id !== null);
    if (firstAssigned) {
      await selectRow(firstAssigned[0]);
      await page.waitForTimeout(1200);
      const meta = (await text(".rp .d-title + .micro")) ?? "NO PANEL";
      const mark = await detailMark();
      note("plan-review-decision", { id: firstAssigned[0], mark, meta: meta.slice(0, 80) });
      if (!/batch solve/i.test(meta) || mark !== "Proposed") {
        problem(`selecting ${firstAssigned[0]} in the pending review did not show its batch decision: ${mark} · ${meta.slice(0, 80)}`);
      }
      await vetPanel(page, ".rp", `detail · pending-plan draft record (${firstAssigned[0]})`);
      await closeDetail();
    }
    // A proposed delivery is drawn end to end, like a booked one: the miles
    // its timeline lists are the miles on the map.
    const proposedDelivery = world.shipments.find(
      (s) => s.destination_point && pending.decisions[s.id]?.facility_id,
    );
    if (!proposedDelivery) problem("the pending plan proposes no delivery: a proposed delivery's route is untested");
    else {
      await selectRow(proposedDelivery.id);
      await page.waitForSelector(".rp .tl", { timeout: 20000 });
      await waitForMapIdle(page, 20000);
      await page.waitForTimeout(2500); // the road fetch, and the redraw after it
      const miles = await roadMilesDrawn(proposedDelivery.id);
      note("proposed-delivery-route", { id: proposedDelivery.id, legs: await timelineLegs(), ...miles });
      if (miles.drawn !== miles.listed) {
        problem(
          `${proposedDelivery.id} is proposed with ${miles.listed} road miles in its timeline, but the map draws ${miles.drawn}`,
        );
      }
      await shot(page, "28a-proposed-delivery");
      await closeDetail();
    }
    await vetPanel(page, ".lp", "worklist · plan review the log opened with");
    await shot(page, "28-plan-review-at-load");

    // A reload is not an escape from a review that lives in the log.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".lp tr.row", { timeout: 30000 });
    await waitForMapIdle(page);
    await page.waitForTimeout(2000);
    const afterReload = await planState("after a reload");
    if (afterReload.commitLabel !== expectLabel) {
      problem(`a reload left the review: the action reads "${afterReload.commitLabel}", expected "${expectLabel}"`);
    }
    await shot(page, "28b-plan-review-after-reload");

    // A commit names the plan it means, not just the head it was solved
    // against: one carrying the wrong batch id must be refused, and the
    // refusal must leave the review exactly where it was — nothing booked,
    // the plan still pending on the server, the operator told why.
    armed.commit409 = true; // this ONE refusal is the point of the check
    await page.route("**/api/commands/optimize", async (route) => {
      const body = JSON.parse(route.request().postData() ?? "{}");
      if (!body.commit) return route.continue();
      await route.continue({ postData: JSON.stringify({ ...body, batch_id: "BATCH-NOT-PENDING" }) });
    });
    await page.click(".lp .plan .btn.primary");
    await waitNotBusy(page);
    await page.waitForTimeout(3000);
    const refusal = {
      toast: await toastText(),
      pending: (await api("/api/map")).pending_plan?.batch_id ?? null,
    };
    note("commit-wrong-batch-id", refusal);
    if (!/not the pending plan/i.test(refusal.toast)) {
      problem(`a commit naming the wrong plan was not refused in words the operator can read: ${refusal.toast}`);
    }
    if (refusal.pending !== pending.batch_id) {
      problem(`a refused commit changed what is pending: ${refusal.pending}, expected ${pending.batch_id}`);
    }
    await page.unroute("**/api/commands/optimize");
    armed.commit409 = false; // any later 409 on this path is a real defect
    // The refusal booked nothing, so the review it refused is still the head's:
    // the app must be holding it again by now.
    await page.waitForFunction(
      (label) => document.querySelector(".lp .plan .btn.primary")?.textContent.trim() === label,
      expectLabel,
      { timeout: 20000 },
    ).catch(() => null);
    const afterRefusal = await planState("after a refused commit");
    if (afterRefusal.commitLabel !== expectLabel) {
      problem(`a refused commit lost the review: the action reads "${afterRefusal.commitLabel}", expected "${expectLabel}"`);
    }
    await shot(page, "28c-plan-review-after-refused-commit");

    // Committing the plan: the headline of the whole product. What the
    // operator reviewed is what gets booked — every assignable shipment at
    // once — and the plan stops being pending the moment it is.
    await dismissToast();
    await page.click(".lp .plan .btn.primary");
    await waitNotBusy(page);
    await page.waitForTimeout(1500);
    // Read the confirmation FIRST: notices fade on a 7s timer, and the map
    // settling below can take longer than that on its own.
    const commitToast = await toastText();
    if (commitToast) await vetPanel(page, ".toast", "toast · plan committed");
    await page.waitForTimeout(1500);
    await waitForMapIdle(page, 15000);
    const afterCommit = await api("/api/map");
    const stillPlanned = afterCommit.shipments.filter((s) => s.status === "planned").map((s) => s.id);
    const marks = await worklistMarks();
    const committed = {
      pending: afterCommit.pending_plan,
      stillPlanned,
      booked: afterCommit.shipments.filter((s) => s.destination).length,
      planBar: !!(await page.$(".lp .plan")),
      stillInPlan: Object.entries(marks).filter(([, mark]) => mark === "Proposed" || mark === "No route").map(([id]) => id),
      unbookedMarks: stillPlanned.map((id) => `${id}: ${marks[id] ?? "no row"}`),
    };
    const committedArcs = (await mapDiagnostics(page)).rendered.arcs;
    note("plan-committed-at-load", { commitToast, ...committed, arcs: committedArcs });
    if (!commitToast.includes(`Plan committed: ${pending.assigned} of ${planTotal}`)) {
      problem(`committing the plan did not confirm what it booked: ${commitToast}`);
    }
    if (committed.pending) problem("the committed plan is still pending on the server");
    if (stillPlanned.length !== pending.unassigned) {
      problem(
        `${stillPlanned.length} shipments are still unbooked after the commit ` +
          `(${stillPlanned.join(",")}), expected the ${pending.unassigned} the plan could not place`,
      );
    }
    for (const id of stillPlanned) {
      if (!["Unbooked", "Trapped"].includes(marks[id])) {
        problem(`${id} is still unbooked after the commit, but its row reads "${marks[id] ?? "no row"}"`);
      }
    }
    if (committed.stillInPlan.length) problem(`rows still read as part of a plan after the commit: ${committed.stillInPlan.join(", ")}`);
    if (committed.planBar) problem("the worklist kept its plan bar after the commit");
    // The proposal was dashed; what it booked is drawn solid.
    if (committedArcs["arcs-planned"]) problem("planned arcs still drawn after the commit");
    if (!committedArcs["arcs-booked"]) problem("the commit booked routes but the map draws none");
    await shot(page, "28d-plan-committed-at-load");
    await vetPanel(page, ".lp", "worklist · the review committed");
  }

  // -- the closure story this world ships with (§7.9) -----------------------
  // A hub is SHUT when an active facility_closed disruption names it: the
  // summary's `open` flag is the standing state, not the disruption, so every
  // "is this facility usable" question here goes through the disruption log.
  const closedFacilities = new Set(
    world.disruptions
      .filter((d) => d.status === "active" && d.kind === "facility_closed")
      .map((d) => d.target_id),
  );
  const trappedCargo = world.shipments.filter((s) => s.trapped);
  const bookedStops = world.shipments.flatMap((s) =>
    (s.destination?.stops ?? []).map((stop) => ({ shipment: s.id, ...stop })),
  );
  const allocatedAt = (facilityId) =>
    world.shipments.filter((s) => s.status === "allocated" && s.origin_facility_id === facilityId);
  // The hub the harness closes itself, later. Picked BY ID, never as "the first
  // marker in the DOM": that pick can land on the hub the world already shut,
  // and the flow would then issue a closure against a closed facility. Prefer
  // one with cargo standing on it, so the trap path is the one exercised.
  const openFacilities = world.facilities.filter((f) => f.open && !closedFacilities.has(f.id));
  const disruptTarget =
    openFacilities.find((f) => allocatedAt(f.id).length > 0) ?? openFacilities[0] ?? null;
  note("closure-story", {
    closed: [...closedFacilities],
    trapped: trappedCargo.map((s) => `${s.id}@${s.origin_facility_id}`),
    dwells: bookedStops.length,
    transitDwells: bookedStops.filter((s) => s.role === "transit").length,
    disruptTarget: disruptTarget?.id ?? null,
    disruptWouldTrap: disruptTarget ? allocatedAt(disruptTarget.id).map((s) => s.id) : [],
  });
  if (!closedFacilities.size) problem("no facility is shut in this world: the closure story is untested");
  if (!trappedCargo.length) problem("no cargo is trapped in this world: the closure story is untested");
  if (!disruptTarget) throw new Error("no open facility to close: the disruption flow cannot run");
  if (closedFacilities.has(disruptTarget.id)) {
    problem(`the disruption flow would close ${disruptTarget.id}, which is already shut`);
  }

  // Rows must state origin and destination explicitly, in readable times.
  await showAll();
  const firstRow = await page.$eval(".lp tr.row", (r) => ({
    from: r.querySelector(".c-route > div")?.textContent.trim() ?? "",
    to: r.querySelector(".c-route .to")?.textContent.trim() ?? "",
    text: r.textContent,
  }));
  note("first-row", { from: firstRow.from, to: firstRow.to });
  if (!firstRow.from || !/^→\s*\S/.test(firstRow.to)) problem("the first worklist row does not state where from and where to");
  if (ISO.test(firstRow.text)) problem("a worklist row shows raw ISO timestamps");

  // Trapped cargo, before anything is selected: the worklist row carries the
  // alarm mark and says where the goods stand, and the hub they stand at says
  // so too — an operator reads it off either surface.
  for (const stuck of trappedCargo) {
    const row = rowOf(stuck.id);
    await row.scrollIntoViewIfNeeded();
    const rowText = (await row.textContent()) ?? "";
    const mark = ((await row.locator(".st").first().textContent()) ?? "").trim();
    const [hubTrapped] = await hubStates([stuck.origin_facility_id]);
    note("trapped-at-load", { id: stuck.id, at: stuck.origin_facility_id, mark, hubTrapped });
    if (mark !== "Trapped") problem(`${stuck.id} is trapped but its worklist row reads "${mark}"`);
    if (!rowText.includes(facilityName(stuck.origin_facility_id))) {
      problem(`${stuck.id}'s row does not name ${facilityName(stuck.origin_facility_id)}, where it stands: ${rowText.slice(0, 140)}`);
    }
    if (!hubTrapped.present || !hubTrapped.classes.includes("trapped")) {
      problem(`the hub ${stuck.origin_facility_id} does not show it holds trapped cargo`);
    }
    if (!hubTrapped.inSight) {
      problem(`the hub holding trapped cargo (${stuck.origin_facility_id}) is out of sight at the initial fit`);
    }
    if (ISO.test(rowText)) problem(`${stuck.id}'s row shows raw ISO timestamps`);
  }
  let diag = await mapDiagnostics(page);
  note("map-initial", diag);
  if (!diag.rendered.arcs["arcs-booked"]) problem("no booked arcs rendered at initial view");
  if (!diag.rendered.lanes) problem("no lanes rendered at initial view");
  // Nothing is selected here, so the road miles are unfetched: every booked
  // delivery must still connect its customer dot to the network with a dashed
  // great-circle connector, or the dot floats on its own.
  if (world.shipments.some((s) => s.destination_point && s.destination)) {
    if (!diag.rendered.arcs["arcs-road-estimated"]) {
      problem("booked deliveries draw no last-mile connector with nothing selected — customer dots float unattached");
    }
    if (diag.rendered.arcs["arcs-road"]) {
      problem("road geometry was fetched with nothing selected (the per-selection cost control is gone)");
    }
  }
  if (diag.hubCount !== world.facilities.length) problem(`expected every hub on the map, got ${diag.hubCount}`);
  let dev = await markerDeviation(page, world.facilities);
  note("marker-deviation-initial", dev);
  if (dev.maxDev > 1 || dev.nonAbsolute) problem(`marker placement: ${JSON.stringify(dev)}`);
  const framed = await hubsOutOfSight(page);
  note("hubs-at-initial-fit", framed);
  if (framed.underPanel.length) {
    problem(`facility markers under a panel at initial fit: ${framed.underPanel.join(",")}`);
  }
  if (framed.underCard.length) {
    problem(`facility markers under a card floating on the map at initial fit: ${framed.underCard.join(",")}`);
  }
  if (framed.offCanvas.length) {
    problem(`facility markers outside the map canvas at initial fit: ${framed.offCanvas.join(",")}`);
  }
  const attribCovered = await attributionCovered(page);
  note("attribution-at-initial-fit", { coveredBy: attribCovered });
  if (attribCovered.length) problem(`the map attribution is covered at initial fit by ${attribCovered.join(", ")}`);
  const controlsAtLoad = await mapControlsCovered(page);
  for (const hidden of controlsAtLoad) {
    problem(`the map control "${hidden.control}" is ${hidden.why} with nothing selected`);
  }
  // Endpoint dots: the businesses at the ends of the network. One marker per
  // business — several shipments sharing a site must share its dot, so no two
  // dots may land on the same point.
  const dots = await page.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll(".map-node.endpoint-node")) {
      const r = el.querySelector(".endpoint-dot").getBoundingClientRect();
      out.push({
        title: el.title,
        customer: el.classList.contains("customer-node"),
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
      });
    }
    return out;
  });
  const coincident = [];
  for (let i = 0; i < dots.length; i++) {
    for (let j = i + 1; j < dots.length; j++) {
      const d = Math.hypot(dots[i].x - dots[j].x, dots[i].y - dots[j].y);
      if (d < 1) coincident.push(`${dots[i].title} ~ ${dots[j].title} (${d.toFixed(2)}px)`);
    }
  }
  const customerPoints = new Set(
    world.shipments.filter((s) => s.destination_point).map((s) => s.destination_point.label),
  );
  note("endpoint-dots", {
    dots: dots.length,
    customers: dots.filter((d) => d.customer).length,
    customerPointsInWorld: customerPoints.size,
    coincident,
  });
  if (!dots.length) problem("no endpoint dots on the map (booked origins and delivery customers)");
  if (!dots.some((d) => d.customer)) problem("no customer dots on the map, though the world has deliveries");
  if (coincident.length) problem(`endpoint dots not deduped: ${coincident.join("; ")}`);
  // Every customer point must be inside the initial fit — the frame is the
  // whole network, dots included.
  const dotsOffFrame = await page.evaluate(() => {
    const canvas = document.querySelector(".map-canvas").getBoundingClientRect();
    const out = [];
    for (const el of document.querySelectorAll(".map-node.customer-node")) {
      const r = el.querySelector(".endpoint-dot").getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx < canvas.left || cx > canvas.right || cy < canvas.top || cy > canvas.bottom) {
        out.push(el.title);
      }
    }
    return out;
  });
  note("customer-dots-in-frame", { off: dotsOffFrame });
  if (dotsOffFrame.length) problem(`customer points outside the initial fit: ${dotsOffFrame.join("; ")}`);
  // A dot standing next to a hub must never take that hub's click.
  const closest = await page.evaluate((HUB) => {
    const dotRects = [...document.querySelectorAll(".map-node.endpoint-node .endpoint-dot")].map(
      (d) => d.getBoundingClientRect(),
    );
    let best = null;
    for (const m of document.querySelectorAll(HUB)) {
      const r = m.querySelector(".node-box").getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      for (const d of dotRects) {
        const dist = Math.hypot(d.left + d.width / 2 - cx, d.top + d.height / 2 - cy);
        if (!best || dist < best.dist) best = { id: m.querySelector(".node-label").textContent, dist };
      }
    }
    return best;
  }, HUB);
  if (closest) {
    const opened = await clickHub(closest.id);
    note("hub-nearest-a-dot", { hub: closest.id, dotPx: Math.round(closest.dist), opened });
    if (opened !== closest.id) {
      problem(`a dot ${Math.round(closest.dist)}px from ${closest.id} stole its click (opened ${opened})`);
    }
    await backToShipments();
  }
  // Every hub must open ITSELF when its square is really clicked — neighbours
  // overlapping at continental zoom included (the arbitration decides by
  // distance, so DOM stacking is not the test; the facility that opens is).
  const hubFailures = [];
  for (const f of world.facilities) {
    const got = await clickHub(f.id);
    if (got === undefined) continue;
    if (got !== f.id) hubFailures.push(`${f.id} -> ${got}`);
    await backToShipments();
  }
  note("hub-clicks", { failures: hubFailures });
  if (hubFailures.length) problem(`hub squares not clickable (click lands elsewhere): ${hubFailures.join("; ")}`);
  // Every origin diamond must select ITS shipment when clicked at its visual
  // centre — unless that centre lies inside a hub's drawn square, where the
  // square (the larger visible affordance) wins by design.
  const diamondFailures = [];
  const diamondIds = await page.$$eval(".map-node.origin-node", (all) =>
    all.map((el) => (el.getAttribute("title") || "").split(" ")[0]),
  );
  for (const id of diamondIds) {
    const diamond = page.locator(`.map-node.origin-node[title^="${id} "], .map-node.origin-node[title="${id}"]`).first();
    const b = await diamond.boundingBox({ timeout: 3000 }).catch(() => null);
    if (!b) continue;
    const insideHubSquare = await page.evaluate(
      ([x, y, hubSelector]) =>
        [...document.querySelectorAll(`${hubSelector} .node-box`)].some((box) => {
          const r = box.getBoundingClientRect();
          return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
        }),
      [b.x + b.width / 2, b.y + b.height / 2, HUB],
    );
    if (insideHubSquare) continue;
    await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
    await page.waitForTimeout(500);
    const selectedId = await selectedRowId();
    const opened = await detailId();
    if (selectedId !== id || opened !== id) diamondFailures.push(`${id}: row=${selectedId} detail=${opened}`);
    await backToShipments();
  }
  note("diamond-clicks", { diamonds: diamondIds.length, failures: diamondFailures });
  if (diamondFailures.length) problem(`origin diamonds not clickable: ${diamondFailures.join("; ")}`);

  // Hubs drawn on a WRAPPED world copy (after an ordinary pan) must still open themselves.
  const wrapFailures = [];
  const panAway = async () => {
    await page.evaluate(() => window.__nodalMap.jumpTo({ center: [-110, 20], zoom: 2.2 }));
    await page.waitForTimeout(800);
  };
  for (const id of ["SYD", "NRT", "SHA", "ICN", "LAX", "SCL"]) {
    await panAway();
    const [state] = await hubStates([id]);
    // Skip hubs off-screen on this copy.
    if (!state.present || !state.inSight) continue;
    const got = await clickHub(id);
    if (got !== id) wrapFailures.push(`${id} -> ${got}`);
    await backToShipments();
  }
  note("wrapped-copy-clicks", { failures: wrapFailures });
  if (wrapFailures.length) problem(`hub clicks on a wrapped world copy misfire: ${wrapFailures.join("; ")}`);
  await panAway();
  await fit();
  // FIT after a pan must frame the network exactly as the first fit did. The
  // camera comes back to the same centre and zoom on its own; the markers do
  // not, because MapLibre keeps each marker on the world copy nearest where it
  // was last drawn. Unless the fit re-homes them, the Pacific hubs stay on the
  // copy the pan left them on — off the canvas — and the hub holding the
  // trapped cargo goes with them.
  const afterRefit = await hubsOutOfSight(page);
  // Several shipments can be stranded at the same hub: name it once.
  const trappedHubsHidden = [...new Set(trappedCargo.map((s) => s.origin_facility_id))].filter(
    (id) => afterRefit.underPanel.includes(id) || afterRefit.offCanvas.includes(id),
  );
  note("hubs-after-a-refit", { ...afterRefit, trappedHubsHidden });
  if (afterRefit.underPanel.length) {
    problem(`facility markers under a panel after a pan + FIT: ${afterRefit.underPanel.join(",")}`);
  }
  if (afterRefit.offCanvas.length) {
    problem(`facility markers outside the map canvas after a pan + FIT: ${afterRefit.offCanvas.join(",")}`);
  }
  if (trappedHubsHidden.length) {
    problem(`the hub holding trapped cargo is out of sight after a pan + FIT: ${trappedHubsHidden.join(",")}`);
  }
  // Keyboard activation goes to the focused marker itself.
  const keyHub = world.facilities.some((f) => f.id === "LHR") ? "LHR" : world.facilities[0].id;
  await hub(keyHub).focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
  const kbd = await detailId();
  note("keyboard-activation", { hub: keyHub, opened: kbd });
  if (kbd !== keyHub) problem(`Enter on the focused ${keyHub} hub opened ${kbd}`);
  await shot(page, "01b-facility-from-the-map");
  await backToShipments();
  await shot(page, "01-loaded");
  await vetPanel(page, ".lp", "worklist · loaded, nothing selected");

  // Focus mode: selecting a shipment leaves only ITS nodes on the map and
  // fits them; closing the panel brings everything (and the camera) back.
  const zoomBefore = diag.zoom;
  await showAll();
  const bookedRow = () =>
    page
      .locator(".lp tr.row")
      .filter({ has: page.locator(".st", { hasText: /^Booked$/ }) })
      .first();
  const openBookedRow = async () => {
    await bookedRow().click();
    await page.waitForSelector(".rp .tl", { timeout: 20000 }).catch(() => null);
  };
  await openBookedRow();
  await waitForMapIdle(page, 15000);
  await page.waitForTimeout(500);
  const bookedMark = await detailMark();
  const bookedTitle = (await text(".rp .d-title")) ?? "";
  const hasTimeline = !!(await page.$(".rp .tl"));
  diag = await mapDiagnostics(page);
  note("booked-selection", { id: await detailId(), mark: bookedMark, title: bookedTitle, hasTimeline, hubCount: diag.hubCount, zoom: diag.zoom, selectedArcs: diag.rendered.arcs["arcs-selected"], booked: diag.rendered.arcs["arcs-booked"] });
  if (bookedMark !== "Booked" || !hasTimeline) problem(`booked selection did not load its committed record: ${bookedMark}, timeline ${hasTimeline}`);
  if (!diag.rendered.arcs["arcs-selected"]) problem("booked selection shows no selected arc");
  if (diag.hubCount >= world.facilities.length) problem("focus mode still shows every hub");
  if (diag.rendered.arcs["arcs-booked"]) problem("focus mode still shows other shipments' booked arcs");
  if (!/\S → \S/.test(bookedTitle)) problem(`the detail panel does not state where from and where to: ${bookedTitle}`);
  if (!(await page.$(".rp .verdict .v-big"))) problem("the detail panel states no arrival for a booked shipment");
  const closeBox = await page.locator(".rp .d-top .x").boundingBox();
  if (closeBox.height < 24 || closeBox.width < 24) problem(`detail close button too small: ${JSON.stringify(closeBox)}`);
  const controlsInFocus = await mapControlsCovered(page);
  for (const hidden of controlsInFocus) {
    problem(`the map control "${hidden.control}" is ${hidden.why} with a shipment open`);
  }
  await shot(page, "02-focus");
  await vetPanel(page, ".rp", "detail · booked, focus mode");
  // Every tab of the record, not just the one it opens on.
  for (const tab of ["Why here", "Ruled out"]) {
    const button = page.locator(".rp .dtabs button", { hasText: tab });
    if (!(await button.count())) {
      problem(`the booked record offers no "${tab}" tab`);
      continue;
    }
    await button.click();
    await page.waitForTimeout(400);
    await vetPanel(page, ".rp", `detail · booked, ${tab}`);
    if (ISO.test((await text(".rp")) ?? "")) problem(`the ${tab} tab shows raw ISO timestamps`);
  }
  await closeDetail();
  await page.waitForTimeout(600);
  diag = await mapDiagnostics(page);
  note("after-close", { hubCount: diag.hubCount, zoom: diag.zoom });
  if (diag.hubCount !== world.facilities.length) problem("closing the selection did not restore every hub");
  if (Math.abs(diag.zoom - zoomBefore) > 0.01) problem(`closing the selection did not restore the camera (${zoomBefore} -> ${diag.zoom})`);
  // No raw ISO timestamp anywhere in the detail panel.
  await openBookedRow();
  const panelText = (await text(".rp")) ?? "";
  const isoLeaks = (panelText.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/g) || []).length;
  note("detail-panel-iso", { isoLeaks });
  if (isoLeaks) problem(`detail panel shows ${isoLeaks} raw ISO timestamps`);
  // 3D, then a selection: the map flattens AND the button follows.
  await page.click(".map-controls button:has-text('3D')");
  await page.waitForTimeout(1200);
  await closeDetail();
  await openBookedRow();
  await page.waitForTimeout(800);
  const pitchLabel = await text(".map-controls button:nth-child(2)");
  const pitchAfterSelect = await page.evaluate(() => Math.round(window.__nodalMap.getPitch()));
  note("3d-then-select", { pitchLabel, pitchAfterSelect });
  if (pitchAfterSelect === 0 && pitchLabel !== "3D") problem("3D/2D button desynced from the camera after selecting");
  if (pitchAfterSelect !== 0) await page.click(".map-controls button:nth-child(2)");
  await closeDetail();
  await fit();
  // Selecting an unbooked shipment before it is solved must not blank the network.
  const unsolved = (await api("/api/map")).shipments.find((s) => s.status === "planned");
  if (!unsolved) problem("nothing is left unbooked: the unsolved-selection state is untested");
  else {
    await selectRow(unsolved.id);
    await page.waitForTimeout(800);
    diag = await mapDiagnostics(page);
    note("unbooked-before-solve", { id: unsolved.id, hubCount: diag.hubCount, zoom: diag.zoom });
    if (diag.hubCount !== world.facilities.length) problem("selecting an unsolved shipment hid the network");
    await vetPanel(page, ".rp", "detail · unbooked, nothing solved yet");
    await closeDetail();
  }

  // The trapped shipment's panel: the alarm stands ABOVE everything the
  // decision says (none of it can be executed), and the one clearing path the
  // system offers — Cancel shipment — is right there under it.
  if (trappedCargo.length) {
    const stuck = trappedCargo[0];
    await selectRow(stuck.id);
    await page.waitForSelector(".rp .banner", { timeout: 20000 }).catch(() => null);
    const bannerText = (await text(".rp .banner")) ?? "";
    const placement = await page.evaluate(() => {
      const b = document.querySelector(".rp .banner");
      const facts = document.querySelector(".rp .facts");
      if (!b || !facts) return null;
      return {
        above: b.getBoundingClientRect().bottom <= facts.getBoundingClientRect().top + 1,
        beforeInDom: !!(b.compareDocumentPosition(facts) & Node.DOCUMENT_POSITION_FOLLOWING),
      };
    });
    const cancel = page.locator(".rp .actions button").filter({ hasText: "Cancel shipment" });
    const cancelReady = (await cancel.count()) > 0 && (await cancel.first().isEnabled());
    note("trapped-banner", { id: stuck.id, placement, cancelReady, text: bannerText.slice(0, 140) });
    if (!bannerText) problem(`${stuck.id} is trapped but its detail panel shows no banner`);
    else {
      if (!bannerText.includes(stuck.origin_facility_id)) {
        problem(`the trapped banner does not name ${stuck.origin_facility_id}: ${bannerText.slice(0, 140)}`);
      }
      if (!/manual clearing required/i.test(bannerText)) {
        problem(`the trapped banner does not say the clearing is manual: ${bannerText.slice(0, 140)}`);
      }
      if (ISO.test(bannerText)) problem("the trapped banner shows raw ISO timestamps");
      if (!placement?.above || !placement?.beforeInDom) {
        problem(`the trapped banner is not above the shipment's facts: ${JSON.stringify(placement)}`);
      }
    }
    if (!cancelReady) problem(`${stuck.id} is trapped but its panel offers no usable Cancel shipment`);
    await shot(page, "23-trapped-banner");
    await vetPanel(page, ".rp", `detail · trapped ${stuck.id}`);
    await vetPanel(page, ".lp", `worklist · trapped ${stuck.id} selected`);
    await closeDetail();
    await page.waitForTimeout(400);
  }

  // -- an A→B delivery: timeline, road legs, the customer point -------------
  // Prefer one that leaves the network again from a DIFFERENT facility than it
  // was held at: then the outbound half is a route of its own on the map.
  const deliveries = world.shipments.filter(
    (s) => s.destination_point && s.destination && !s.origin_facility_id,
  );
  const delivery =
    deliveries.find((s) => s.destination.outbound_route.length > 0) ?? deliveries[0];
  if (!delivery) {
    problem("the world has no booked delivery from a coordinate origin to check");
  } else {
    const row = rowOf(delivery.id);
    await row.scrollIntoViewIfNeeded();
    const rowText = (await row.textContent()) ?? "";
    note("delivery-row", { id: delivery.id, text: rowText.slice(0, 200) });
    // The row's destination is the CUSTOMER, with the holding facility as via.
    if (!rowText.includes(delivery.destination_point.label)) {
      problem(`the delivery row does not name its customer: ${rowText.slice(0, 160)}`);
    }
    if (!rowText.includes(`via ${delivery.destination.facility_id}`)) {
      problem(`the delivery row does not name its holding facility as "via": ${rowText.slice(0, 160)}`);
    }
    await selectRow(delivery.id);
    await page.waitForSelector(".rp .tl", { timeout: 20000 });
    await waitForMapIdle(page, 20000);
    // The road miles are fetched per selection: give the provider its answer
    // and the redraw that follows it.
    await page.waitForTimeout(2500);
    const tags = await timelineTags();
    const legs = await timelineLegs();
    const timelineText = (await text(".rp .tl")) ?? "";
    note("delivery-timeline", { id: delivery.id, tags, legs });
    for (const need of ["Road, first mile", "Road, last mile"]) {
      if (!legs.includes(need)) problem(`${delivery.id}'s timeline has no "${need}" leg (${legs.join(", ")})`);
    }
    for (const need of ["Hold", "Delivered"]) {
      if (!tags.includes(need)) problem(`${delivery.id}'s timeline has no ${need} row (${tags.join(", ")})`);
    }
    // Every leg named against the record the engine wrote: a lane leg must
    // never read as a mile just because of where it falls in the list.
    const labels = await itineraryLabels(page, delivery.id);
    note("delivery-timeline-labels", { id: delivery.id, ...labels });
    if (labels.error) problem(`${delivery.id}: ${labels.error}`);
    else {
      if (labels.laneLegsMislabelled.length) {
        problem(`${delivery.id} labels lane legs as miles: ${labels.laneLegsMislabelled.join("; ")}`);
      }
      if (labels.expected.join("|") !== labels.shown.join("|")) {
        problem(
          `${delivery.id}'s timeline legs read ${labels.shown.join("/")}, ` +
            `the record says ${labels.expected.join("/")}`,
        );
      }
    }
    if (ISO.test(timelineText)) problem("the timeline shows raw ISO timestamps");
    const deliveryTitle = (await text(".rp .d-title")) ?? "";
    const deliveryVerdict = (await text(".rp .verdict")) ?? "";
    if (!deliveryTitle.includes(delivery.destination_point.label)) {
      problem(`the detail panel's destination is not the customer: ${deliveryTitle.slice(0, 160)}`);
    }
    if (!deliveryVerdict.includes(delivery.destination.facility_id)) {
      problem(`the detail panel does not name the facility the delivery is held at: ${deliveryVerdict.slice(0, 160)}`);
    }
    diag = await mapDiagnostics(page);
    note("delivery-map", {
      road: diag.rendered.road,
      roadReal: diag.rendered.arcs["arcs-road"],
      roadEstimated: diag.rendered.arcs["arcs-road-estimated"],
      selectedArcs: diag.rendered.arcs["arcs-selected"],
      dots: diag.dotCount,
      hubCount: diag.hubCount,
    });
    if (!diag.rendered.road) problem("the selected delivery draws no road legs (first/last mile)");
    const bookedMiles = await roadMilesDrawn(delivery.id);
    if (bookedMiles.drawn !== bookedMiles.listed) {
      problem(`${delivery.id}'s timeline lists ${bookedMiles.listed} road miles, but the map draws ${bookedMiles.drawn}`);
    }
    if (delivery.destination.outbound_route.length > 0 && diag.rendered.arcs["arcs-selected"] < 2) {
      problem(
        `the selected delivery draws ${diag.rendered.arcs["arcs-selected"]} route arcs; ` +
          "both the inbound and the outbound half are expected",
      );
    }
    // The customer's dot: present, emphasized, inside the focus fit — and the
    // origin carries ONE marker, the diamond, with no dot doubled under it.
    const markers = await page.evaluate(() => {
      const centre = (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width };
      };
      const canvas = document.querySelector(".map-canvas").getBoundingClientRect();
      const panels = [...document.querySelectorAll(".lp, .rp")].map((p) => p.getBoundingClientRect());
      const diamonds = [...document.querySelectorAll(".map-node.origin-node .origin-diamond")].map(centre);
      const allDots = [...document.querySelectorAll(".map-node.endpoint-node .endpoint-dot")].map(centre);
      const plain = [...document.querySelectorAll(".map-node.endpoint-node:not(.selected) .endpoint-dot")].map(centre);
      const doubled = diamonds.filter((d) =>
        allDots.some((p) => Math.hypot(p.x - d.x, p.y - d.y) < 2),
      ).length;
      const el = document.querySelector(".map-node.customer-node.selected .endpoint-dot");
      const base = { diamonds: diamonds.length, dots: allDots.length, doubled, plainSize: plain[0]?.w ?? null };
      if (!el) return { ...base, customer: null };
      const c = centre(el);
      return {
        ...base,
        customer: {
          size: Math.round(c.w * 10) / 10,
          onScreen:
            c.x > canvas.left && c.x < canvas.right && c.y > canvas.top && c.y < canvas.bottom,
          underPanel: panels.some((p) => c.x > p.left && c.x < p.right && c.y > p.top && c.y < p.bottom),
        },
      };
    });
    note("delivery-markers", markers);
    if (markers.doubled) problem(`${markers.doubled} origin diamond(s) have a redundant endpoint dot under them`);
    if (!markers.customer) problem("the selected delivery's customer point has no emphasized dot");
    else {
      if (!markers.customer.onScreen) problem("the focus fit left the customer point off screen");
      if (markers.customer.underPanel) problem("the focus fit parked the customer point under a panel");
      if (markers.customer.size < (markers.plainSize ?? 5) + 2) {
        problem(`the selected customer dot is not emphasized (${markers.customer.size}px against ${markers.plainSize ?? 5}px unselected)`);
      }
    }
    await shot(page, "20-delivery-focus");
    await vetPanel(page, ".rp", `detail · delivery ${delivery.id} (timeline)`);
    await closeDetail();
    await page.waitForTimeout(600);
  }

  // -- one line per road mile, in every state -------------------------------
  // A delivery's first and last mile are ROAD legs. A lane trace that starts
  // at the customer's own origin as well lays a straight second line along the
  // same mile — two paths between the same two points, one of them a lie about
  // how the goods travel. Checked unselected (dashed connectors, one per mile)
  // and selected (the fetched geometry, still one per mile).
  const bookedDeliveries = world.shipments
    .filter((s) => s.destination_point && s.destination)
    .map((s) => s.id);
  /* `focused` — the shipment is SELECTED, so the map is drawing its arcs and
     nothing else. Only then can the pixel rule speak: with every booking on
     screen, a neighbour's route crossing near a hub lands in the query box and
     is indistinguishable from a duplicate. The structural rules below carry
     the unselected case instead, and they are exact — every arc feature names
     the shipment it belongs to. */
  const checkMiles = (label, result, focused = false) => {
    if (result.error) {
      problem(`road miles ${label}: ${result.error}`);
      return;
    }
    note(`road-miles · ${label}`, result);
    for (const mile of result.miles) {
      if (mile.roadFeatures !== 1) {
        problem(`${label} ${mile.what}: ${mile.roadFeatures} road lines draw it, expected exactly one`);
      }
      if (mile.laneArcsAtMileEnds.length) {
        problem(
          `${label} ${mile.what}: a ${mile.laneArcsAtMileEnds.join("/")} lane arc reaches the mile's outer end — ` +
            "the mile is drawn twice, once along the road and once straight",
        );
      }
      if (!focused) continue;
      const laneish = (mile.renderedMidway ?? []).filter((l) => !l.startsWith("arcs-road"));
      if (laneish.length) {
        problem(`${label} ${mile.what}: ${laneish.join(",")} renders midway along the mile — two lines for one mile`);
      }
    }
  };
  /* Each of the selected shipment's own lines, at its own midpoint: exactly one
     feature on the highlight layer and one on its halo. Two means the record
     was traced over the booking (or over the plan) — the same segment, twice. */
  const checkStacking = (label, result, layers = ["arcs-selected", "arcs-selected-halo"]) => {
    note(`trace-stacking · ${label}`, result);
    if (result.features === 0) {
      problem(`${label}: nothing is drawn for it at all`);
      return;
    }
    if (result.identical) {
      problem(`${label}: ${result.identical} of its lines are drawn twice over — one segment, two identical features`);
    }
    for (const segment of result.segments) {
      if (!segment.onScreen) continue;
      for (const layer of layers) {
        if (segment.rendered[layer] !== 1) {
          problem(
            `${label}: ${layer} renders ${segment.rendered[layer]} features at segment ${segment.index}'s midpoint, expected exactly one`,
          );
        }
      }
    }
  };
  if (!bookedDeliveries.length) problem("no booked delivery in this world: the road miles are untested");
  for (const id of bookedDeliveries) checkMiles(`${id} unselected`, await roadMileArcs(page, id));
  await shot(page, "35-road-miles-unselected");
  // Selected, with the provider's answer in: two named deliveries if this
  // world has them, otherwise whatever it does have.
  const mileSubjects = ["DL-0003", "DL-0005"].filter((id) => bookedDeliveries.includes(id));
  for (const id of mileSubjects.length ? mileSubjects : bookedDeliveries.slice(0, 2)) {
    await selectRow(id);
    await page.waitForSelector(".rp .tl", { timeout: 20000 });
    await waitForMapIdle(page, 20000);
    await page.waitForTimeout(3000); // the road fetch, and the redraw after it
    checkMiles(`${id} selected`, await roadMileArcs(page, id), true);
    checkStacking(`${id} selected`, await stackedTraces(page, id));
    await shot(page, `35-road-miles-${id}`);
    await closeDetail();
    await page.waitForTimeout(500);
  }
  await fit();

  // -- dwells on the way (§7.9): every booked journey that stops somewhere ---
  // A stop is a row of its own in the timeline (never a leg), a ring on the
  // map while its shipment is selected, and it must be inside the focus fit —
  // a dwell the operator cannot see is a dwell they cannot reason about.
  const STOP_LABEL = { entry: "Entry", transit: "Cross-dock", exit: "Exit" };
  const withDwells = world.shipments.filter((s) =>
    (s.destination?.stops ?? []).some((stop) => stop.role !== "hold"),
  );
  // A shut facility may appear in no booking at all: the closure rejects every
  // stop, so a re-routed journey exits elsewhere, nothing is left staged behind
  // a closed door, and no leg of any booked route runs into one. Every booking
  // is read, ordinary allocations included — one stop-aware router plans them
  // all, so a shut facility can turn up in any of them.
  // The one exception the engine makes is cargo the closure TRAPPED: it keeps
  // the booking it already had where it stands, so its stay AT THAT facility is
  // the trap itself. Listed, never asserted away — and only there.
  const trappedAt = new Map(trappedCargo.map((s) => [s.id, s.origin_facility_id]));
  const stopsAtAShutFacility = bookedStops.filter((s) => closedFacilities.has(s.facility_id));
  const closedInStops = stopsAtAShutFacility
    .filter((s) => trappedAt.get(s.shipment) !== s.facility_id)
    .map((s) => `${s.shipment}@${s.facility_id} (${s.role})`);
  const trappedInStops = stopsAtAShutFacility
    .filter((s) => trappedAt.get(s.shipment) === s.facility_id)
    .map((s) => `${s.shipment}@${s.facility_id}`);
  const closedExits = world.shipments
    .filter((s) => s.destination?.exit_facility_id && closedFacilities.has(s.destination.exit_facility_id))
    .map((s) => s.id);
  // Every lane a booking travels, resolved against the world's own lane list:
  // the facility a leg ENDS at is a facility the goods are routed into, and a
  // shut one may never be that. (A leg that STARTS at one is what trapped cargo
  // keeps, so only the far end is asserted.)
  const laneById = new Map(world.lanes.map((lane) => [lane.id, lane]));
  const bookedLanes = world.shipments.flatMap((s) =>
    [...(s.destination?.route ?? []), ...(s.destination?.outbound_route ?? [])].map((laneId) => ({
      shipment: s.id,
      laneId,
      lane: laneById.get(laneId) ?? null,
    })),
  );
  const unknownLanes = bookedLanes.filter((l) => !l.lane).map((l) => `${l.shipment}:${l.laneId}`);
  const closedLaneEnds = bookedLanes
    .filter((l) => l.lane && closedFacilities.has(l.lane.to))
    .map((l) => `${l.shipment}:${l.laneId}→${l.lane.to}`);
  const ordinaryWithDwells = withDwells.filter((s) => !s.destination_point);
  note("closed-facility-not-booked", {
    closed: [...closedFacilities],
    closedInStops,
    trappedInStops,
    closedExits,
    closedLaneEnds,
    unknownLanes,
    stopsRead: bookedStops.length,
    lanesRead: bookedLanes.length,
    dwellJourneys: withDwells.map((s) => s.id),
    ordinaryDwellJourneys: ordinaryWithDwells.map((s) => s.id),
    exits: withDwells.map((s) => `${s.id}:${s.destination.exit_facility_id ?? "—"}`),
  });
  if (closedInStops.length) problem(`booked journeys still dwell at a shut facility: ${closedInStops.join(", ")}`);
  if (closedExits.length) problem(`booked deliveries still exit through a shut facility: ${closedExits.join(", ")}`);
  if (closedLaneEnds.length) problem(`booked routes still run into a shut facility: ${closedLaneEnds.join(", ")}`);
  if (unknownLanes.length) problem(`booked routes cite lanes this world does not have: ${unknownLanes.join(", ")}`);
  if (!withDwells.length) problem("no booked journey records a dwell: transit stops are untested");
  if (!ordinaryWithDwells.length) {
    problem("no ORDINARY shipment records a dwell: the stop checks read deliveries only");
  }
  const longestJourney = withDwells.reduce(
    (best, s) => (s.destination.stops.length > (best?.destination.stops.length ?? 0) ? s : best),
    null,
  );
  for (const journey of withDwells) {
    const dwells = journey.destination.stops.filter((stop) => stop.role !== "hold");
    await selectRow(journey.id);
    await page.waitForSelector(".rp .tl", { timeout: 20000 });
    await waitForMapIdle(page, 20000);
    await page.waitForTimeout(1200);
    const stopTags = (await timelineTags()).filter((tag) => Object.values(STOP_LABEL).includes(tag));
    const legs = await timelineLegs();
    const expectedStops = dwells.map((stop) => STOP_LABEL[stop.role]);
    const stopNodes = await hubStates(dwells.map((stop) => stop.facility_id));
    const timelineText = (await text(".rp .tl")) ?? "";
    // Ordinary allocations are routed by the same stop-aware router as
    // deliveries, so they stage through hubs too — and their dwells have to
    // read on screen exactly as a delivery's do, without a customer journey
    // around them.
    const kind = journey.destination_point ? "delivery" : "ordinary";
    note("journey-dwells", { id: journey.id, kind, stopTags, legs, stopNodes });
    if (stopTags.join("|") !== expectedStops.join("|")) {
      problem(
        `${journey.id}'s timeline shows dwells ${stopTags.join("/") || "(none)"}, ` +
          `the booking records ${expectedStops.join("/")}`,
      );
    }
    if (legs.some((leg) => Object.values(STOP_LABEL).includes(leg))) {
      problem(`${journey.id} renders a dwell as a leg row: ${legs.join(", ")}`);
    }
    if (ISO.test(timelineText)) problem(`${journey.id}'s timeline shows raw ISO timestamps`);
    for (const node of stopNodes) {
      if (!node.present) problem(`${journey.id} dwells at ${node.id}, which the focus fit dropped from the map`);
      else if (!node.classes.includes("transit-stop")) problem(`${journey.id}'s dwell at ${node.id} is not marked on the map`);
      else if (!node.inSight) problem(`${journey.id}'s dwell at ${node.id} is out of sight after the focus fit`);
    }
    if (journey === longestJourney) await shot(page, "24-long-timeline");
    if (journey === ordinaryWithDwells[0]) await shot(page, "24b-ordinary-dwells");
    if (journey === longestJourney || journey === ordinaryWithDwells[0]) {
      await vetPanel(page, ".rp", `detail · ${journey.id} (${kind}, ${dwells.length} dwells)`);
    }
    await closeDetail();
    await page.waitForTimeout(400);
  }

  // A facility that stages a truck through says so on its zone: a reservation
  // named for the role, against the shipment that booked it — the operator
  // must be able to tell it from a customer's hold.
  const transitDwell = bookedStops.find((s) => s.role === "transit");
  if (!transitDwell) problem("no booked journey stages through a facility: staging reservations are untested");
  else {
    await openFacility(transitDwell.facility_id);
    const reservations = await page.$$eval(".rp .zone table tbody tr", (rows) =>
      rows.map((tr) => ({
        holder: tr.querySelector("td")?.textContent.trim() ?? "",
        why: tr.querySelector("td:nth-child(2)")?.textContent.trim() ?? "",
      })),
    );
    const staged = reservations.filter((r) => r.holder === transitDwell.shipment);
    note("staging-reservation", {
      facility: transitDwell.facility_id,
      shipment: transitDwell.shipment,
      reservations: reservations.length,
      rows: staged,
    });
    await shot(page, "25-staging-facility");
    await vetPanel(page, ".rp", `facility · ${transitDwell.facility_id} (cross-dock staging)`);
    await vetPanel(page, ".lp", "network · facilities, one open");
    if (!staged.length) {
      problem(
        `${transitDwell.facility_id} stages ${transitDwell.shipment} through, but its zones show no reservation for it ` +
          `(${reservations.length} reservation rows)`,
      );
    } else if (!staged.some((r) => r.why === "Cross-dock")) {
      problem(`the staging reservation is labelled "${staged.map((r) => r.why).join("/")}", expected Cross-dock`);
    }
    // A reservation names its shipment, and the name opens it.
    await page.locator(".rp .zone table button.link", { hasText: new RegExp(`^${transitDwell.shipment}$`) }).first().click();
    await page.waitForTimeout(800);
    const openedFromReservation = await detailId();
    note("reservation-opens-shipment", { shipment: transitDwell.shipment, opened: openedFromReservation });
    if (openedFromReservation !== transitDwell.shipment) {
      problem(`the reservation for ${transitDwell.shipment} opened ${openedFromReservation}`);
    }
    await closeDetail();
  }
  await navTo("Shipments");
  await fit();

  // The review the log opened with was COMMITTED above, so what is still
  // unbooked is what that plan could NOT place — cargo standing in a facility
  // the world has shut, which no solve can route out of. Everything from here
  // on needs a worklist that can actually be worked: one shipment that can be
  // solved on its own. Register one from a COORDINATE origin — cargo standing
  // inside a hub can legitimately be solved to the hub it already stands in,
  // and then there is no route to draw and the arc rule below has nothing to
  // say. (The form's own validation is walked in full further down, on a
  // second one.)
  let solveId =
    (await api("/api/map")).shipments.find(
      (s) => s.status === "planned" && !s.trapped && !unplacedByPlan.includes(s.id),
    )?.id ?? null;
  if (!solveId) {
    solveId = await registerUnbookedShipment("Smoke Solve Origin", 48.85, 2.35);
    note("registered-for-single-solve", { id: solveId });
    if (!solveId) problem("registering a shipment for the single-solve flow did not select it");
  }
  if (!solveId) throw new Error("no solvable unbooked shipment: reset the demo database first");

  await layoutChecks(disruptTarget.id);

  // Single solve + commit.
  await selectRow(solveId);
  await page.click(".rp .actions button:has-text('Solve')");
  await page.waitForSelector(".rp .dtabs", { timeout: 90000 });
  await waitNotBusy(page);
  await waitForMapIdle(page, 15000);
  await page.waitForTimeout(500);
  diag = await mapDiagnostics(page);
  const draftMark = await detailMark();
  const draftRowMark = ((await rowOf(solveId).locator(".st").first().textContent()) ?? "").trim();
  note("after-solve", { arcs: diag.rendered.arcs, hubCount: diag.hubCount, draftMark, draftRowMark });
  if (!diag.rendered.arcs["arcs-selected"]) problem("single solve rendered no selected arc");
  if (draftMark !== "Solved, not booked") problem(`a solved draft's detail reads "${draftMark}"`);
  if (draftRowMark !== draftMark) problem(`a solved draft's row reads "${draftRowMark}", its detail "${draftMark}"`);
  await shot(page, "03-solved");
  await vetPanel(page, ".rp", "detail · unbooked, draft solve");
  await dismissToast();
  await page.click(".rp .actions .btn.primary");
  await waitNotBusy(page);
  await page.waitForTimeout(2500);
  const rowMark = await text(".lp tr.row.sel .st");
  const bookedToast = await toastText();
  note("after-commit", { rowMark, bookedToast });
  if (rowMark !== "Booked") problem(`after the commit the selected row reads ${rowMark}`);
  if (!bookedToast.includes(`${solveId} booked to`)) problem(`the commit gave no confirmation (${bookedToast})`);
  await shot(page, "04-committed");
  await vetPanel(page, ".rp", "detail · just committed");
  if (await page.$(".toast")) await vetPanel(page, ".toast", "toast · commit confirmed");
  await closeDetail();

  // Shipment lifecycle: register via the form, move readiness, cancel.
  await openNewShipment();
  await shot(page, "16-new-shipment-form");
  await vetPanel(page, ".modal", "new shipment · storage (defaults)");
  // Half a customer point can never be routed to: the form has to refuse it,
  // say why, and keep what was typed.
  await field("Customer label").fill("Half A Customer");
  await page.click(".modal .actions .btn.primary");
  await page.waitForTimeout(600);
  const halfProblem = await text(".modal .problem");
  const keptLabel = await field("Customer label").inputValue();
  note("new-shipment-validation", { halfProblem: halfProblem?.slice(0, 120) ?? null, keptLabel });
  await vetPanel(page, ".modal", "new shipment · validation error (half-specified destination)");
  await shot(page, "38-new-shipment-validation");
  if (!halfProblem) problem("a half-specified destination was accepted, or refused silently");
  else if (!/latitude/i.test(halfProblem)) {
    problem(`the form's refusal does not say what is missing: ${halfProblem.slice(0, 120)}`);
  }
  if (keptLabel !== "Half A Customer") problem("the refused form threw away what was typed into it");
  if (await page.$(".modal")) await field("Customer label").fill("");
  await page.locator(".modal input[type='datetime-local']").nth(1).fill("2026-09-06T12:00"); // due
  await dismissToast();
  await register();
  const newId = await selectedRowId();
  const newMark = await text(".lp tr.row.sel .st");
  note("register-shipment", { newId, newMark, dialogGone: !(await page.$(".modal")) });
  if (!newId || !newId.startsWith("SHP-API-")) problem(`the new shipment was not selected (${newId})`);
  if (newMark !== "Unbooked") problem(`the new shipment reads ${newMark}, expected Unbooked`);
  // Move its readiness.
  await page.click(".rp .actions button:has-text('Change ready time')");
  await page.fill(".rp .actions input[type='datetime-local']", "2026-09-02T08:00");
  await vetPanel(page, ".rp", "detail · ready-time editor open");
  await page.click(".rp .actions button:has-text('Save')");
  await waitNotBusy(page);
  await page.waitForTimeout(1500);
  const readyToast = await toastText();
  note("set-ready", { readyToast });
  if (!readyToast.includes("now ready")) problem(`changing the ready time gave no confirmation (${readyToast})`);
  // Cancel it (asks twice).
  await cancelOpenShipment();
  const stillListed = await rowOf(newId).count();
  note("cancel-shipment", { stillListed, panelGone: !(await page.$(".rp")) });
  if (stillListed) problem("the cancelled shipment is still in the worklist");

  // Register an A→B DELIVERY from the same form. The place search is answered
  // with a canned hit (the harness must never depend on a live maps provider),
  // picked for real; the coordinates it books with are then typed explicitly,
  // so the shipment lands in a known place every run.
  const cannedHit = {
    enabled: true,
    places: [{ name: "Smoke Search Hit", address: "1 Test Way, Ottawa", lat: 45.4215, lon: -75.6972 }],
  };
  const answerSearchWith = async (body) => {
    await page.unroute("**/api/places/search*");
    await page.route("**/api/places/search*", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) }),
    );
  };
  const customerSearch = ".modal input[placeholder='Find the customer by name']";
  const searchButton = () =>
    page
      .locator(".modal .searchrow", { has: page.locator("input[placeholder='Find the customer by name']") })
      .locator("button")
      .filter({ hasText: /^Search$/ });
  await answerSearchWith(cannedHit);
  await openNewShipment();
  if (!(await page.$(customerSearch))) problem("the new-shipment form offers no customer place search");
  await page.fill(customerSearch, "smoke depot");
  await searchButton().click();
  await page.waitForSelector(".modal .place-hit", { timeout: 15000 });
  await vetPanel(page, ".modal", "new shipment · place search results");
  // A search that matched nothing, and a provider that is not configured at
  // all: both have to SAY which, rather than leaving an empty control that
  // looks like it is still thinking.
  for (const [label, body, expect] of [
    ["nothing matched", { enabled: true, places: [] }, /nothing matched/i],
    ["no maps provider", { enabled: false, places: [] }, /no maps provider is configured/i],
  ]) {
    await answerSearchWith(body);
    await page.fill(customerSearch, `smoke ${label}`).catch(() => null);
    if (await searchButton().count()) {
      await searchButton().click();
      await page.waitForTimeout(1200);
    }
    const said = (await text(".modal .form")) ?? "";
    const hits = await page.$$eval(".modal .place-hit", (all) => all.length);
    note(`place-search-${label.replace(/\s+/g, "-")}`, { hits, says: expect.test(said) });
    await vetPanel(page, ".modal", `new shipment · place search: ${label}`);
    await shot(page, `32-search-${label.replace(/\s+/g, "-")}`);
    if (hits) problem(`the ${label} search still lists ${hits} hits`);
    if (!expect.test(said)) problem(`the ${label} search does not say so in the form`);
  }
  // Back to the canned hit, and pick it for real.
  await answerSearchWith(cannedHit);
  await page.click(".modal .actions button:has-text('Cancel')");
  await page.waitForTimeout(300);
  await openNewShipment();
  await page.fill(customerSearch, "smoke depot");
  await searchButton().click();
  await page.waitForSelector(".modal .place-hit", { timeout: 15000 });
  await page.click(".modal .place-hit");
  await page.waitForTimeout(300);
  const picked = {
    label: await field("Customer label").inputValue(),
    lat: await field("Customer latitude").inputValue(),
    lon: await field("Customer longitude").inputValue(),
  };
  note("place-search-pick", picked);
  if (picked.label !== "Smoke Search Hit" || Math.abs(Number(picked.lat) - 45.4215) > 1e-4) {
    problem(`picking a search hit did not fill the customer fields: ${JSON.stringify(picked)}`);
  }
  const hintText = (await text(".modal .form p.sub")) ?? "";
  if (!/delivery/i.test(hintText) || /Left empty/.test(hintText)) {
    problem(`a filled destination does not read as a delivery (${hintText})`);
  }
  // Deterministic coordinates, typed over the picked ones.
  await field("Customer label").fill("Smoke Customer Site");
  await field("Customer latitude").fill("45.42");
  await field("Customer longitude").fill("-75.7");
  await field("Days held for the customer").fill("3");
  await page.locator(".modal input[type='datetime-local']").nth(1).fill("2026-09-25T12:00"); // deliver by
  await shot(page, "21-new-delivery-form");
  await vetPanel(page, ".modal", "new shipment · delivery, search hit picked");
  await register();
  const deliveryId = await selectedRowId();
  const deliveryRowText = (await text(".lp tr.row.sel")) ?? "";
  const newCustomerDot = await page.evaluate(
    (id) =>
      [...document.querySelectorAll(".map-node.customer-node")].some((el) => el.title.includes(id)),
    deliveryId ?? "",
  );
  note("register-delivery", { deliveryId, row: deliveryRowText.slice(0, 200), newCustomerDot });
  if (!deliveryId || !deliveryId.startsWith("SHP-API-")) problem(`the new delivery was not selected (${deliveryId})`);
  if (!deliveryRowText.includes("Smoke Customer Site")) {
    problem(`the new delivery's row does not name its customer: ${deliveryRowText.slice(0, 160)}`);
  }
  if (!/not routed yet/.test(deliveryRowText)) {
    problem(`an unrouted delivery row does not say so: ${deliveryRowText.slice(0, 160)}`);
  }
  if (!newCustomerDot) problem("the new delivery's customer point has no dot on the map");
  const deliveryPanel = (await text(".rp")) ?? "";
  if (!/(hold|held)\D{0,40}3\s?d/i.test(deliveryPanel)) {
    problem("the detail panel of an unrouted delivery does not state the 3-day hold it was registered with");
  }
  await vetPanel(page, ".rp", "detail · delivery registered, not routed yet");
  await cancelOpenShipment();
  const deliveryStillListed = deliveryId ? await rowOf(deliveryId).count() : 0;
  note("cancel-delivery", { deliveryStillListed });
  if (deliveryStillListed) problem("the cancelled delivery is still in the worklist");
  await page.unroute("**/api/places/search*");

  // A delivery across the date line: a Pacific hub as its origin, a customer
  // just WEST of ±180. The two are ~27° apart, but longitudes taken literally
  // make that 333° the long way round — a doubled world at zoom ~1 with the
  // region crushed into a corner. The fit must frame the short way.
  // The origin must be OPEN: nothing routes out of a shut facility, so a closed
  // Pacific hub (SYD in the closure story) cannot carry this flow — that case
  // gets its own check below.
  const pacific = ["BNE", "SYD", "MEL"].find(
    (id) => world.facilities.some((f) => f.id === id) && !closedFacilities.has(id),
  );
  if (!pacific) {
    problem("the world has no open Pacific hub (BNE/SYD/MEL): the antimeridian fit is untested");
  } else {
    await openNewShipment();
    await field("Origin facility").selectOption(pacific);
    await field("Customer label").fill("Smoke Dateline Depot");
    await field("Customer latitude").fill("-16.5");
    await field("Customer longitude").fill("-179.6");
    await field("Days held for the customer").fill("2");
    await page.locator(".modal input[type='datetime-local']").nth(1).fill("2026-11-30T12:00");
    await register();
    const datelineId = await selectedRowId();
    if (!datelineId || !datelineId.startsWith("SHP-API-")) {
      problem(`the dateline delivery was not registered and selected (${datelineId})`);
    }
    await page.click(".rp .actions button:has-text('Solve')");
    await page.waitForSelector(".rp .dtabs", { timeout: 90000 });
    await waitNotBusy(page);
    await waitForMapIdle(page, 20000);
    await page.waitForTimeout(1500);
    const datelineSolved = !!(await page.$(".rp .tl"));
    const datelineLegs = await timelineLegs();
    // Longitudes the viewport spans: 360° occupy 512·2^zoom CSS px.
    const datelineFit = await page.evaluate(() => {
      const map = window.__nodalMap;
      const canvas = map.getContainer().getBoundingClientRect();
      const dot = document.querySelector(".map-node.customer-node.selected .endpoint-dot");
      const r = dot && dot.getBoundingClientRect();
      const x = r && r.left + r.width / 2;
      const y = r && r.top + r.height / 2;
      return {
        zoom: Number(map.getZoom().toFixed(2)),
        lng: Number(map.getCenter().lng.toFixed(2)),
        visibleLonSpan: Math.round((360 * canvas.width) / (512 * Math.pow(2, map.getZoom()))),
        customerDot: !r
          ? null
          : { onScreen: x > canvas.left && x < canvas.right && y > canvas.top && y < canvas.bottom },
      };
    });
    note("dateline-delivery", { id: datelineId, origin: pacific, solved: datelineSolved, legs: datelineLegs, fit: datelineFit });
    await shot(page, "22-dateline-fit");
    if (!datelineSolved) {
      problem(`the dateline delivery from ${pacific} did not solve, so its focus fit is untested`);
    } else {
      if (datelineFit.visibleLonSpan >= 360) {
        problem(`the dateline focus fit spans ${datelineFit.visibleLonSpan}° of longitude — the world is doubled`);
      }
      if (!(datelineFit.zoom > 2)) problem(`the dateline focus fit zoomed out to ${datelineFit.zoom}`);
      if (!datelineFit.customerDot) problem("the dateline delivery's customer point has no selected dot");
      else if (!datelineFit.customerDot.onScreen) problem("the dateline focus fit left the customer point off screen");
      // Its origin is a FACILITY: whatever leaves first is a lane, or — when it
      // is held where it starts — the whole journey is the one last mile. A
      // first mile is the one thing this delivery cannot have.
      if (datelineLegs[0] === "Road, first mile") {
        problem(`a facility-origin delivery labels its first leg a first mile (${datelineLegs.join(", ")})`);
      }
      const lastMiles = datelineLegs.filter((leg) => leg === "Road, last mile").length;
      if (lastMiles !== 1) {
        problem(`the dateline delivery has ${lastMiles} last-mile legs (${datelineLegs.join(", ")})`);
      }
    }
    await cancelOpenShipment();
    const datelineLeft = datelineId ? await rowOf(datelineId).count() : 0;
    note("cancel-dateline", { datelineLeft });
    if (datelineLeft) problem("the cancelled dateline delivery is still in the worklist");
    await closeDetail();
  }

  /* A facility's zone charts, read the way an operator reads them: each day's
     drawn bar against the dashed 100% line, and both against the numbers the
     day's own tooltip states. A bar is drawn as a share of that day's
     capacity on an axis that tops out at 150%. */
  const zoneCharts = () =>
    page.evaluate(() =>
      [...document.querySelectorAll(".rp .zone")].map((zone) => {
        const chart = zone.querySelector(".bars")?.getBoundingClientRect() ?? null;
        const days = [...zone.querySelectorAll(".bars .slot")].map((slot) => {
          const bar = slot.querySelector("i");
          const box = bar.getBoundingClientRect();
          const numbers = /:\s*(\d+) \/ (\d+|no limit) slots/.exec(slot.title ?? "");
          return {
            occ: numbers ? Number(numbers[1]) : null,
            cap: numbers && numbers[2] !== "no limit" ? Number(numbers[2]) : null,
            height: box.height,
            over: bar.classList.contains("over"),
            escapes: chart ? box.top < chart.top - 1 || box.bottom > chart.bottom + 1 : false,
          };
        });
        return {
          zone: zone.querySelector(".zone-h .id")?.textContent.trim() ?? "",
          head: zone.querySelector(".zone-h > .m:last-child")?.textContent.replace(/\s+/g, " ").trim() ?? "",
          chartHeight: chart ? chart.height : 0,
          days,
        };
      }),
    );
  const checkCharts = (label, charts) => {
    for (const chart of charts) {
      for (const day of chart.days) {
        if (day.escapes) {
          problem(`${label} ${chart.zone}: a bar paints outside its chart`);
          break;
        }
        if (day.occ === null || day.cap === null) continue;
        const share = day.cap > 0 ? day.occ / day.cap : day.occ > 0 ? 1.5 : 0;
        if (day.over !== share > 1) {
          problem(
            `${label} ${chart.zone}: a day at ${day.occ}/${day.cap} is ${day.over ? "marked" : "not marked"} over capacity`,
          );
          break;
        }
        const drawn = day.height / Math.max(1, chart.chartHeight);
        const owed = Math.min(share, 1.5) / 1.5;
        if (Math.abs(drawn - owed) > 0.06) {
          problem(
            `${label} ${chart.zone}: a day at ${day.occ}/${day.cap} draws a bar ${Math.round(drawn * 100)}% of the chart, ` +
              `where its share of capacity puts it at ${Math.round(owed * 100)}%`,
          );
          break;
        }
      }
    }
  };

  // The SHUT facility's own panel: it must say Closed (whatever the standing
  // open flag says), and its occupancy bars — trapped cargo over a zeroed
  // capacity — must stay inside their chart instead of painting the panel.
  const shutHubId = [...closedFacilities][0];
  if (shutHubId) {
    await openFacility(shutHubId);
    const shutMark = await detailMark();
    const shutCharts = await zoneCharts();
    note("shut-facility-panel", { facility: shutHubId, mark: shutMark, zones: shutCharts.map((c) => `${c.zone}: ${c.head}`) });
    await shot(page, "27-shut-facility-panel");
    await vetPanel(page, ".rp", `facility · ${shutHubId} (closed, trapped cargo, zeroed zones)`);
    if (shutMark !== "Closed") problem(`the shut facility's panel does not say Closed (${shutMark})`);
    checkCharts(shutHubId, shutCharts);
    const controlsBesideFacility = await mapControlsCovered(page);
    for (const hidden of controlsBesideFacility) {
      problem(`the map control "${hidden.control}" is ${hidden.why} with a facility open`);
    }
    await closeDetail();
  }

  // -- a facility whose capacity was CUT, and a zone driven to zero ---------
  // The cut is the whole story of such a facility, and it is a story the chart
  // has to tell: occupancy standing above the day's effective capacity. The
  // trap is scale — capacity jumps back tenfold the day the cut lifts, and a
  // chart drawn against THAT flattens the days it is over into a stripe.
  const cutDisruption = world.disruptions.find(
    (d) => d.status === "active" && d.kind === "capacity_reduced" && d.facility_id,
  );
  if (!cutDisruption) {
    problem("no facility runs under a capacity cut in this world: that panel state is untested");
  } else {
    const cutId = cutDisruption.facility_id;
    await openFacility(cutId);
    const charts = await zoneCharts();
    note("cut-capacity-panel", { facility: cutId, disruption: cutDisruption.id, charts });
    checkCharts(cutId, charts);
    await vetPanel(page, ".rp", `facility · ${cutId} (capacity cut ${Math.round(cutDisruption.magnitude * 100)}%)`);
    await shot(page, "29-cut-capacity-panel");
    if (!charts.some((c) => c.days.some((d) => d.over))) {
      problem(`${cutId} runs under a ${cutDisruption.id} cut, but no zone chart marks a day over capacity`);
    }
    // Now drive one of its zones to ZERO capacity while cargo stands in it —
    // an OPEN facility in the state a closure puts a shut one in.
    const zoneWithCargo = charts.find((c) => Number(c.head.split("/")[0]) > 0)?.zone ?? null;
    note("zone-to-zero", { facility: cutId, zone: zoneWithCargo });
    if (!zoneWithCargo) {
      problem(`${cutId} has no occupied zone to take offline: the zero-capacity zone is untested`);
    } else {
      const zoneBlock = () =>
        page
          .locator(".rp .zone")
          .filter({ has: page.locator(".zone-h .id", { hasText: new RegExp(`^${zoneWithCargo}$`) }) })
          .first();
      await dismissToast();
      await zoneBlock().locator("button", { hasText: /^Take offline/ }).click();
      await waitNotBusy(page);
      await page.waitForTimeout(2500);
      const offlineBanner = page.locator(".rp .banner").filter({ hasText: zoneWithCargo }).filter({ hasText: /offline/ }).first();
      if (!(await offlineBanner.count())) {
        problem(`taking ${zoneWithCargo} offline left no notice of it on the facility panel`);
      } else {
        const zeroed = (await zoneCharts()).find((c) => c.zone === zoneWithCargo) ?? null;
        note("zero-capacity-zone", { zone: zoneWithCargo, head: zeroed?.head ?? null, overDays: zeroed?.days.filter((d) => d.over).length ?? 0 });
        await vetPanel(page, ".rp", `facility · ${cutId} (${zoneWithCargo} offline: capacity 0 with cargo in it)`);
        await shot(page, "30-zero-capacity-zone");
        if (!zeroed) problem(`${zoneWithCargo} vanished from the panel after going offline`);
        else {
          if (!/ \/ 0 slots today$/.test(zeroed.head)) {
            problem(`${zoneWithCargo} is offline but its header reads "${zeroed.head}", expected a zeroed capacity`);
          }
          if (!zeroed.days.some((d) => d.over)) problem(`${zoneWithCargo} holds cargo at zero capacity but no day is marked over`);
          checkCharts(`${cutId} (zone offline)`, [zeroed]);
        }
        // Put it back: later flows read this facility's real capacity.
        await offlineBanner.locator("button", { hasText: "End now" }).click();
        await waitNotBusy(page);
        await page.waitForTimeout(2000);
        const restored = (await zoneCharts()).find((c) => c.zone === zoneWithCargo) ?? null;
        note("zone-back-online", { zone: zoneWithCargo, head: restored?.head ?? null, toast: await toastText() });
        if (restored && / \/ 0 slots today$/.test(restored.head)) {
          problem(`ending the offline window left ${zoneWithCargo} at zero capacity on the panel`);
        }
      }
    }
    await closeDetail();
  }
  await navTo("Shipments");
  await fit();

  // Nothing routes OUT of a shut facility: a shipment registered at the closed
  // hub must solve to no feasible destination naming the closure, read as
  // trapped, and stay unbooked — Cancel is the operator's clearing path.
  const shutOrigin = [...closedFacilities][0];
  if (shutOrigin) {
    await openNewShipment();
    await field("Origin facility").selectOption(shutOrigin);
    await register();
    const shutId = await selectedRowId();
    await page.click(".rp .actions button:has-text('Solve')");
    await page.waitForSelector(".rp .dtabs", { timeout: 90000 });
    await waitNotBusy(page);
    await page.waitForTimeout(1000);
    const shutChosen = !!(await page.$(".rp .tl"));
    // The summary block itself must name the cause — not just the lines below it.
    const shutBanners = await page.$$eval(".rp .banner", (all) =>
      all.map((b) => b.textContent.replace(/\s+/g, " ").trim()),
    );
    const shutText = shutBanners.join(" | ");
    const shutMark = await text(".lp tr.row.sel .st");
    const shutRow = (await api("/api/map")).shipments.find((s) => s.id === shutId);
    const namesClosure = /No feasible destination/i.test(shutText) && /closed/i.test(shutText) && shutText.includes(shutOrigin);
    note("closed-origin-refused", {
      shutOrigin, shutId, shutChosen, shutMark,
      status: shutRow?.status, trappedFlag: shutRow?.trapped, namesClosure,
      banners: shutText.slice(0, 260),
    });
    if (shutChosen) problem(`a shipment at shut ${shutOrigin} was given a destination`);
    if (!namesClosure) {
      problem(`the closed-origin refusal does not name its cause in the summary (${shutText.slice(0, 160)})`);
    }
    if (shutRow?.status !== "planned") problem(`the closed-origin shipment is ${shutRow?.status}, expected still unbooked`);
    if (shutMark !== "Trapped" || !shutRow?.trapped) problem(`the closed-origin shipment is not marked trapped (row reads ${shutMark}, flag ${shutRow?.trapped})`);
    await vetPanel(page, ".rp", "detail · unassignable (no feasible destination, uniform cause)");
    await page.locator(".rp .dtabs button", { hasText: "Ruled out" }).click();
    await page.waitForTimeout(400);
    await vetPanel(page, ".rp", "detail · unassignable, Ruled out");
    await shot(page, "36-unassignable-decision");
    // This cargo is trapped because the facility it stands in was ALREADY
    // shut: it never had a booking, and no banner may tell an operator it is
    // keeping one. What it must say is how to clear it.
    if (!shutRow?.destination && /keeps (the |its )?booking/i.test(shutText)) {
      problem(`${shutId} has no booking, but its banner says it keeps one: ${shutText.slice(0, 160)}`);
    }
    if (!/Cancel shipment/i.test(shutText)) {
      problem(`${shutId} is trapped at a shut origin, but its banner does not point at the way to clear it: ${shutText.slice(0, 160)}`);
    }
    // The banner's own link goes to the facility that is the cause.
    const causeLink = page.locator(".rp .banner button.link", { hasText: shutOrigin });
    if (!(await causeLink.count())) problem(`the closed-origin banner offers no way to open ${shutOrigin}`);
    else {
      await causeLink.first().click();
      await page.waitForSelector(".rp .zone", { timeout: 15000 });
      await page.waitForTimeout(600);
      const openedCause = await detailId();
      if (openedCause !== shutOrigin) problem(`the closed-origin banner's link opened ${openedCause}, expected ${shutOrigin}`);
      // And a facility that is already shut must not offer to close it again —
      // the closure's own End now / Change end are the controls.
      const footer = (await text(".rp .actions")) ?? "";
      const closureControls = await page.$$eval(".rp .banner .banner-row button", (all) =>
        all.map((b) => b.textContent.trim()),
      );
      note("shut-facility-footer", { facility: shutOrigin, footer, closureControls });
      if (/Close for \d+ day/i.test(footer)) {
        problem(`${shutOrigin} is already closed, yet its panel offers to close it again`);
      }
      if (!closureControls.includes("End now") || !closureControls.includes("Change end")) {
        problem(`${shutOrigin}'s panel does not offer the controls that DO apply to its closure (${closureControls.join(", ")})`);
      }
      await closeDetail();
    }
    await navTo("Shipments");
    if (shutId) {
      await selectRow(shutId);
      await cancelOpenShipment();
    }
    await closeDetail();
  }

  // Rebalance (asks twice); any outcome message is fine.
  await dismissToast();
  await page.click(".lp .head button:has-text('Rebalance')");
  await page.click(".lp .head button:has-text('Confirm?')");
  await waitNotBusy(page);
  await page.waitForTimeout(1500);
  const rebalanceToast = await toastText();
  note("rebalance", { rebalanceToast });
  if (!/transfer|balanced/.test(rebalanceToast)) problem(`Rebalance gave no outcome (${rebalanceToast})`);

  // Network operations: register a facility (coords picked off the map),
  // connect it with a lane, then grow it — add a zone, resize a zone.
  await navTo("Network");
  await closeDetail();
  await shot(page, "17-network");
  await vetPanel(page, ".lp", "network · facilities");
  for (const tab of ["Lanes", "Disruptions", "Facilities"]) {
    await page.locator(".lp .head .tabs .tab", { hasText: new RegExp(`^${tab}`) }).click();
    await page.waitForTimeout(300);
    if (tab !== "Facilities") await vetPanel(page, ".lp", `network · ${tab.toLowerCase()}`);
  }
  await page.click(".lp .head button:has-text('+ Facility')");
  await page.waitForSelector(".modal", { timeout: 10000 });
  await vetPanel(page, ".modal", "new facility · fresh form");
  const facilityNameInput = ".modal input[placeholder='e.g. Calgary Foothills']";
  await page.fill(facilityNameInput, "Smoke Yard");
  // Arm the pick, then Escape must cancel it (the dialog comes back untouched).
  await page.click(".modal button:has-text('Pick on map')");
  await page.waitForTimeout(300);
  if (!(await page.$(".pick-hint"))) problem("armed pick shows no hint");
  else await vetPanel(page, ".pick-hint", "pick hint · armed");
  if (await page.locator(".modal").isVisible()) problem("the facility dialog is still visible while picking");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  if (!(await page.locator(".modal").isVisible())) problem("Escape did not cancel the pick");
  // Arm again and really pick: the click's coordinates must land in the form.
  await page.click(".modal button:has-text('Pick on map')");
  await page.waitForTimeout(300);
  // Open ocean, well clear of every hub: a pick must not land on a marker.
  const pick = await page.evaluate(() => {
    const map = window.__nodalMap;
    const r = map.getContainer().getBoundingClientRect();
    const p = map.project([-25, -30]);
    // A click lands on a whole pixel: what is expected is that pixel's point.
    const x = Math.round(r.left + p.x);
    const y = Math.round(r.top + p.y);
    const at = map.unproject([x - r.left, y - r.top]);
    return { x, y, lat: at.lat, lon: at.lng };
  });
  await page.mouse.click(pick.x, pick.y);
  await page.waitForTimeout(400);
  const latField = Number(await field("Latitude").inputValue());
  const lonField = Number(await field("Longitude").inputValue());
  note("pick-on-map", { pick, latField, lonField });
  if (!(Math.abs(latField - pick.lat) < 0.05) || !(Math.abs(lonField - pick.lon) < 0.05)) {
    problem(`picked coordinates missed the click: expected ${pick.lat},${pick.lon}, form has ${latField},${lonField}`);
  }
  if ((await page.inputValue(facilityNameInput)) !== "Smoke Yard") problem("the facility form lost its state across the map pick");
  // What the form says when it refuses: the rule it is enforcing, in the
  // dialog, with the fields it is talking about still filled in.
  const latField0 = await field("Latitude").inputValue();
  await field("Latitude").fill("not-a-latitude");
  await page.click(".modal .actions .btn.primary");
  await page.waitForTimeout(600);
  const facilityProblem = await text(".modal .problem");
  note("network-validation", { facilityProblem });
  await vetPanel(page, ".modal", "new facility · validation error");
  await shot(page, "37-network-validation");
  if (!facilityProblem) problem("registering a facility with a nonsense latitude said nothing");
  else if (!/latitude/i.test(facilityProblem)) {
    problem(`the facility form's refusal does not name the field: ${facilityProblem}`);
  }
  await field("Latitude").fill(latField0);
  await dismissToast();
  await register();
  const facilityToast = await toastText();
  const worldAfterFacility = await api("/api/map");
  const newFacility = worldAfterFacility.facilities.find((f) => f.name === "Smoke Yard");
  diag = await mapDiagnostics(page);
  note("register-facility", { facilityToast, newFacility: newFacility?.id, hubCount: diag.hubCount });
  if (!/registered with/.test(facilityToast)) problem(`registering a facility gave no confirmation (${facilityToast})`);
  if (!newFacility) throw new Error("the registered facility is not in the map state");
  if (diag.hubCount !== world.facilities.length + 1) problem(`the new facility's hub is not on the map (${diag.hubCount} hubs)`);
  if (Math.abs(newFacility.lat - pick.lat) > 0.05 || Math.abs(newFacility.lon - pick.lon) > 0.05) {
    problem(`the facility landed away from the pick: ${newFacility.lat},${newFacility.lon}`);
  }
  // A lane needs two DISTINCT facilities; the form must say that.
  await page.click(".lp .head button:has-text('+ Lane')");
  await page.waitForSelector(".modal", { timeout: 10000 });
  await vetPanel(page, ".modal", "new lane · fresh form");
  const sameFacility = await field("From").inputValue();
  await field("To").selectOption(sameFacility);
  await page.click(".modal .actions .btn.primary");
  await page.waitForTimeout(600);
  const laneProblem = await text(".modal .problem");
  note("network-lane-validation", { sameFacility, laneProblem });
  if (!laneProblem || !/distinct/i.test(laneProblem)) {
    problem(`a lane from ${sameFacility} to itself was not refused with a reason: ${laneProblem}`);
  }
  // A lane both ways to an existing hub, at the mode's computed distance/time.
  await field("From").selectOption(newFacility.id);
  await field("To").selectOption(world.facilities[0].id);
  await dismissToast();
  await register();
  const laneToast = await toastText();
  note("register-lane", { laneToast });
  if (!/km/.test(laneToast) || !/registered/.test(laneToast)) problem(`registering a lane gave no distance/time confirmation (${laneToast})`);
  await shot(page, "18-network-registered");
  if (await page.$(".modal")) problem("the lane dialog did not close after registering");
  // Reopening must start a fresh session: no stale coordinates from an
  // earlier pick may survive into a later registration. Escape closes it.
  await page.click(".lp .head button:has-text('+ Facility')");
  await page.waitForSelector(".modal", { timeout: 10000 });
  const staleLat = await field("Latitude").inputValue();
  note("network-reopen-fresh", { staleLat });
  if (staleLat !== "") problem(`the reopened facility dialog kept stale picked coordinates (${staleLat})`);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  if (await page.$(".modal")) problem("Escape did not close the facility dialog");
  // Grow the new facility from its panel: add a zone, then resize one.
  await openFacility(newFacility.id);
  const zonesBefore = await page.$$eval(".rp .zone", (z) => z.length);
  await page.click(".rp .actions button:has-text('Add zone')");
  await page.fill(".rp .actions input[aria-label='Slots']", "30");
  await vetPanel(page, ".rp", `facility · ${newFacility.id} (add-zone form open)`);
  await dismissToast();
  await page.click(".rp .actions .btn.primary");
  await waitNotBusy(page);
  await page.waitForTimeout(2000);
  const addToast = await toastText();
  const zonesAfter = await page.$$eval(".rp .zone", (z) => z.length);
  note("add-zone", { zonesBefore, zonesAfter, addToast });
  if (!/added to/.test(addToast)) problem(`adding a zone gave no confirmation (${addToast})`);
  if (zonesAfter !== zonesBefore + 1) problem(`the added zone did not appear on the panel (${zonesBefore} -> ${zonesAfter})`);
  await page.locator(".rp .zone input[placeholder='slots']").first().fill("42");
  await dismissToast();
  await page.locator(".rp .zone button", { hasText: "Resize" }).first().click();
  await waitNotBusy(page);
  await page.waitForTimeout(2000);
  const capToast = await toastText();
  const firstZoneHead = (await zoneCharts())[0]?.head ?? "";
  note("resize-zone", { capToast, firstZoneHead });
  if (!/base capacity is now 42/.test(capToast)) problem(`resizing a zone gave no confirmation (${capToast})`);
  if (!/\/ 42 slots today/.test(firstZoneHead)) problem(`the resized zone does not show / 42 slots (${firstZoneHead})`);
  await shot(page, "19-new-facility-zones");
  await vetPanel(page, ".rp", `facility · ${newFacility.id} (just registered, zone added)`);
  await closeDetail();
  await navTo("Shipments");

  // The flows above have worked the worklist all the way down — everything the
  // opening review booked, plus everything they registered and then cancelled.
  // What is left is cargo nothing can route, and planning everything is only
  // offered with more than one unbooked shipment. Give the batch flow a real
  // worklist: coordinate-origin shipments that travel, so the plan has
  // something to place and the map has arcs to draw.
  // Inland, and several hundred km from the nearest hub in each case: an
  // origin sitting on top of the facility the plan picks draws an arc a couple
  // of pixels long, and "did the plan draw anything" then answers no for a
  // reason that has nothing to do with the plan.
  const seeds = [
    ["Smoke Batch Origin A", 39.0, -98.5], // US plains, ~700 km from DEN
    ["Smoke Batch Origin B", -31.4, -64.2], // Córdoba, ~650 km from BUE
  ];
  const unbookedCount = async () =>
    (await api("/api/map")).shipments.filter((s) => s.status === "planned").length;
  const seeded = [];
  while ((await unbookedCount()) < 3 && seeds.length > 0) {
    const [label, lat, lon] = seeds.shift();
    seeded.push(await registerUnbookedShipment(label, lat, lon));
  }
  note("seeded-for-batch-plan", { seeded, unbooked: await unbookedCount() });

  const planAll = async () => {
    await dismissToast();
    await page.click(".lp .head .btn.primary");
    await waitNotBusy(page);
    await page.waitForTimeout(1500);
  };
  const discardPlan = async () => {
    await page.click(".lp .plan button:has-text('Discard')");
    await waitNotBusy(page);
    await page.waitForTimeout(800);
  };

  // Planning with a BOOKED row selected: its committed record must survive.
  await showAll();
  await openBookedRow();
  await planAll();
  const keptMark = await detailMark();
  const keptTimeline = !!(await page.$(".rp .tl"));
  note("booked-selection-survives-plan", { keptMark, keptTimeline });
  if (!keptTimeline || keptMark !== "Booked") problem("planning wiped the selected booked shipment's committed record");
  // The plan's notice must not cover the decision it asks for, nor a sheet's
  // own heading.
  const discardClear = await clearAt(".lp .plan .btn:not(.primary)");
  await navTo("What-if");
  const sheetHeadClear = await clearAt(".sheet .d-title");
  note("notice-vs-controls", { toast: await toastText(), discardClear, sheetHeadClear });
  if (discardClear !== "clear") problem(`Discard is covered while the plan's notice is up (${discardClear})`);
  if (sheetHeadClear !== "clear") problem(`the notice covers the What-if heading (${sheetHeadClear})`);
  await navTo("Shipments");
  await discardPlan();
  await closeDetail();

  // Plan → select → discard → plan → commit.
  await planAll();
  const planLabel = (await text(".lp .plan .btn.primary")) ?? "";
  diag = await mapDiagnostics(page);
  const planMarks = await worklistMarks();
  const placedId = Object.entries(planMarks).find(([, mark]) => mark === "Proposed")?.[0] ?? null;
  note("plan-preview", { planLabel, proposed: Object.values(planMarks).filter((m) => m === "Proposed").length, plannedArcs: diag.rendered.arcs["arcs-planned"] });
  if (!/^Commit \d+ bookings$/.test(planLabel)) problem(`after planning the action reads "${planLabel}"`);
  if (!(await page.$(".lp .plan button:has-text('Discard')"))) problem("no Discard with a plan up");
  if (!diag.rendered.arcs["arcs-planned"]) problem("plan preview rendered no planned arcs");
  await shot(page, "05-plan-preview");
  await vetPanel(page, ".lp", "worklist · batch plan up");
  // A row the plan PLACED: its draft has a route to show and to draw, which a
  // row the plan could not place has neither of.
  if (!placedId) problem("the plan placed nothing: the draft-record flow is untested");
  else {
    await selectRow(placedId);
    await waitForMapIdle(page, 15000);
    await page.waitForTimeout(1200);
    const meta = (await text(".rp .d-title + .micro")) ?? "NO PANEL";
    if (!/batch solve/i.test(meta) || !(await page.$(".rp .tl"))) {
      problem(`selecting a shipment during the plan did not show its batch decision (${meta.slice(0, 80)})`);
    }
    // Selected inside the review, the draft's route is highlighted like any
    // other selection — and, like any other, drawn once. (The highlight moves
    // it off arcs-planned onto arcs-selected while it is the selection.)
    checkStacking(`${placedId} selected in plan review`, await stackedTraces(page, placedId));
    await shot(page, "06-select-during-plan");
    await vetPanel(page, ".rp", "detail · batch-plan draft record");
    await closeDetail();
  }
  await discardPlan();
  const afterDiscard = (await text(".lp .head .btn.primary")) ?? "";
  diag = await mapDiagnostics(page);
  if (!/^Plan \d+ unbooked$/.test(afterDiscard)) problem(`after Discard the action reads "${afterDiscard}"`);
  if (diag.rendered.arcs["arcs-planned"]) problem("planned arcs still rendered after Discard");
  await planAll();
  // "N of M can be booked": what the plan can book, out of what it covers. A
  // shipment the solver could not place stays unbooked — committing books the
  // assignable ones and leaves exactly the rest.
  const planCounts = /(\d+) of (\d+)/.exec((await text(".lp .plan .txt b")) ?? "");
  const expectedBooked = Number(planCounts?.[1] ?? -1);
  const expectedLeft = Number(planCounts?.[2] ?? -1) - expectedBooked;
  await dismissToast();
  await page.click(".lp .plan .btn.primary");
  await waitNotBusy(page);
  await page.waitForTimeout(1500);
  const batchToast = await toastText();
  await page.waitForTimeout(1500);
  const afterBatch = await api("/api/map");
  const unbookedLeft = afterBatch.shipments.filter((s) => s.status === "planned").length;
  const needsAction = afterBatch.shipments.filter((s) => s.status === "planned" || s.trapped).length;
  const needsActionShown = Number(await text(".lp .head .tabs .tab:first-child .n"));
  note("after-commit-plan", { unbookedLeft, batchToast, expectedBooked, expectedLeft, needsAction, needsActionShown });
  if (unbookedLeft !== expectedLeft) {
    problem(
      `${unbookedLeft} unbooked shipments remain after the commit, expected ${expectedLeft} ` +
        `(the plan booked ${expectedBooked} of ${planCounts?.[2]})`,
    );
  }
  if (needsActionShown !== needsAction) {
    problem(`the worklist counts ${needsActionShown} shipments needing action, the read model has ${needsAction}`);
  }
  if (!batchToast.includes(`${expectedBooked} of`)) problem(`commit toast reports the wrong count: ${batchToast}`);
  await shot(page, "07-after-commit-plan");
  // What the plan booked out of a hub the world has SHUT: such a shipment is
  // trapped the instant it is booked. Recorded, not asserted — the choice is
  // the engine's, and the UI reports it faithfully either way (the mark shows
  // up on these rows too) — but the run must never hide it.
  const bookedInAShutHub = afterBatch.shipments
    .filter((s) => s.status === "allocated" && closedFacilities.has(s.origin_facility_id))
    .map((s) => `${s.id}@${s.origin_facility_id}${s.trapped ? " (trapped)" : ""}`);
  const newlyBookedInAShutHub = bookedInAShutHub.filter(
    (entry) => !trappedCargo.some((s) => entry.startsWith(`${s.id}@`)),
  );
  note("booked-out-of-a-shut-facility", { bookedInAShutHub, newlyBookedInAShutHub });

  // Closing a facility from its own panel — the hub picked by id at load:
  // open, and never the one the world already shut. Then its closure is ended
  // from the disruptions table — the cargo the closure trapped included.
  const closedId = disruptTarget.id;
  const activeDisruptions = async () =>
    (await api("/api/map")).disruptions.filter((d) => d.status === "active").length;
  await openFacility(closedId);
  const facilityState = await detailMark();
  if (facilityState === "Closed") problem(`the disruption flow is about to close ${closedId}, which is already closed`);
  // Whose goods are standing there RIGHT NOW (the worklist has moved since
  // load): exactly those are what this closure traps.
  const standingAt = async (id) =>
    (await api("/api/map")).shipments
      .filter((s) => s.status === "allocated" && !s.trapped && s.origin_facility_id === id)
      .map((s) => s.id);
  const standing = await standingAt(closedId);
  const disruptionsBefore = await activeDisruptions();
  await shot(page, "08-facility");
  await vetPanel(page, ".rp", `facility · ${closedId} (open, about to be closed)`);
  await dismissToast();
  await page.click(".rp .actions .btn.danger");
  await page.click(".rp .actions button:has-text('Confirm close?')");
  await waitNotBusy(page);
  await page.waitForTimeout(2500);
  const disruptToast = await toastText();
  const closedMark = await detailMark();
  note("after-disrupt", { closedId, facilityState, standing, disruptionsBefore, closedMark, toast: disruptToast });
  if (closedMark !== "Closed") problem(`${closedId} was just closed, but its panel reads ${closedMark}`);
  if ((await activeDisruptions()) !== disruptionsBefore + 1) problem(`closing ${closedId} did not add an active disruption`);
  if (standing.length === 0) {
    // Nothing was standing at this hub, so the no-trap notice is what gets
    // asserted: the clause must not appear when nothing was stranded.
    note("disrupt-no-trap", { closedId, why: "no allocated cargo stands at this facility" });
    if (/trapped at/.test(disruptToast)) problem(`closing ${closedId} stranded nothing, yet the notice claims a trap: ${disruptToast}`);
  } else {
    if (!disruptToast.includes(`trapped at ${closedId}`)) {
      problem(
        `closing ${closedId} stranded ${standing.join(", ")}, but the notice does not say so: ${disruptToast}`,
      );
    }
    if (!/manual clearing required/.test(disruptToast)) {
      problem(`the trap notice does not say the clearing is manual: ${disruptToast}`);
    }
    if (await page.$(".toast")) await vetPanel(page, ".toast", "toast · a closure's trapped clause");
    // And the worklist marks it there and then — no reload, no re-selection.
    await navTo("Shipments");
    const markNow = (await worklistMarks())[standing[0]] ?? null;
    note("newly-trapped-row", { id: standing[0], markNow });
    if (markNow !== "Trapped") problem(`${standing[0]} was trapped by the closure but its row reads "${markNow}"`);
    await shot(page, "08b-trapped-by-closure");
  }
  await navTo("Network");
  await page.locator(".lp .head .tabs .tab", { hasText: /^Disruptions/ }).click();
  await page.waitForTimeout(300);
  const disruptionRow = page.locator(".lp table.t tbody tr").filter({ hasText: closedId }).filter({ hasText: /closed/ }).first();
  if (!(await disruptionRow.count())) problem(`no disruption row for the closed facility ${closedId}`);
  else {
    const tabCount = Number(await text(".top .nav .tab .n.hot"));
    if (tabCount !== disruptionsBefore + 1) {
      problem(`the Network tab counts ${tabCount} active disruptions, the read model has ${disruptionsBefore + 1}`);
    }
    await vetPanel(page, ".lp", "network · disruptions, one just added");
    // The row names the facility, and the name opens it.
    await disruptionRow.locator("button.link").first().click();
    await page.waitForTimeout(600);
    const opened = await detailId();
    note("disruption-row-opens-facility", { opened });
    if (opened !== closedId) problem(`the disruption row opened ${opened}, expected ${closedId}`);
    await dismissToast();
    await disruptionRow.locator("button", { hasText: "End now" }).click();
    await waitNotBusy(page);
    await page.waitForTimeout(2500);
    const disruptionsAfter = await activeDisruptions();
    note("after-end-disruption", { disruptionsAfter, toast: await toastText(), mark: await detailMark() });
    if (disruptionsAfter !== disruptionsBefore) problem(`End now left ${disruptionsAfter} active disruptions (had ${disruptionsBefore} before the closure)`);
    if ((await detailMark()) !== "Open") problem(`${closedId} was reopened, but its panel still reads ${await detailMark()}`);
    await closeDetail();
    // Reopening the facility releases what it trapped: the mark goes from the
    // row, and the read model stops calling the cargo trapped.
    if (standing.length) {
      await page.waitForTimeout(1500);
      await navTo("Shipments");
      const markAfter = (await worklistMarks())[standing[0]] ?? null;
      const stillTrapped = (await api("/api/map")).shipments
        .filter((s) => standing.includes(s.id) && s.trapped)
        .map((s) => s.id);
      note("trap-cleared", { closedId, standing, markAfter, stillTrapped });
      if (markAfter === "Trapped") problem(`${standing[0]} still reads Trapped after ${closedId} reopened`);
      if (stillTrapped.length) problem(`${stillTrapped.join(", ")} is still trapped after ${closedId} reopened`);
    }
  }
  await navTo("Shipments");
  await fit();

  // 3D from a regional view: dive to the NEAREST hub; 2D restores the view.
  await page.evaluate(() => window.__nodalMap.jumpTo({ center: [5, 50], zoom: 5 }));
  await page.waitForTimeout(600);
  await page.click(".map-controls button:has-text('3D')");
  await page.waitForTimeout(2500);
  await waitForMapIdle(page, 20000);
  diag = await mapDiagnostics(page);
  const diveCenter = await page.evaluate(() => window.__nodalMap.getCenter());
  note("3d", { zoom: diag.zoom, pitch: diag.pitch, zones: diag.rendered.zones, center: diveCenter });
  if (!diag.rendered.zones) problem("3D view renders no zone extrusions");
  if (Math.abs(diveCenter.lng - 5) > 15 || Math.abs(diveCenter.lat - 50) > 15) {
    problem(`3D dive left the region the operator was looking at: ${JSON.stringify(diveCenter)}`);
  }
  await shot(page, "09-3d");
  await page.click(".map-controls button:has-text('2D')");
  await page.waitForTimeout(600);
  const back = await page.evaluate(() => ({ zoom: window.__nodalMap.getZoom(), pitch: window.__nodalMap.getPitch() }));
  if (Math.abs(back.zoom - 5) > 0.01 || back.pitch !== 0) problem(`2D did not restore the pre-dive view: ${JSON.stringify(back)}`);
  await fit();

  // The sheet views: each opens, reads cleanly and returns to the map.
  for (const tab of ["Schedule", "Forecast", "What-if", "History"]) {
    await navTo(tab);
    await page.waitForTimeout(1500);
    await shot(page, `10-sheet-${tab.toLowerCase().replace("-", "")}`);
    if (!(await page.$(".sheet"))) {
      problem(`${tab} opened no sheet`);
      continue;
    }
    await vetPanel(page, ".sheet", `${tab} · freshly opened`);
    if (ISO.test((await text(".sheet")) ?? "")) problem(`${tab} shows raw ISO timestamps`);
  }
  await navTo("Shipments");
  if (await page.$(".sheet")) problem("returning to Shipments left a sheet over the map");

  // Schedule is one row per WINDOW the goods occupy (§7.9), not one per
  // shipment: every dwell on the way is a booking, and a delivery's last mile
  // is the movement that ends it. The sheet must render every row the API
  // serves, say what each row IS in the same words the detail panel uses,
  // and — with shipment ids repeating down the table — key its rows by
  // something unique, which React complains about loudly when it is not.
  const consoleBeforeSchedule = report.console.length;
  await navTo("Schedule");
  await page.waitForSelector(".sheet table.t tbody tr.row", { timeout: 20000 });
  await page.waitForTimeout(800);
  const schedule = await api("/api/schedules");
  const scheduleRows = await page.$$eval(".sheet table.t tbody tr.row", (rows) =>
    rows.map((tr) => ({
      shipment: tr.querySelector("td:nth-child(2)")?.textContent.trim() ?? "",
      role: tr.querySelector("td:nth-child(3)")?.textContent.trim() ?? "",
      text: tr.textContent.trim(),
    })),
  );
  const scheduleCount = (await text(".sheet .tools .micro")) ?? "";
  const movements = schedule.movements ?? [];
  const scheduleShipments = new Set(movements.map((m) => m.shipment_id)).size;
  const countRole = (rows, role) => rows.filter((r) => r.role === role).length;
  const transitWindows = movements.filter((m) => m.role === "transit").length;
  const lastMileWindows = movements.filter((m) => m.role === "last_mile").length;
  // A duplicate React key is exactly the defect one-row-per-shipment keying
  // would cause here, and it only ever shows up in the console.
  const keyWarnings = report.console
    .slice(consoleBeforeSchedule)
    .filter((c) => /key/i.test(c.text))
    .map((c) => `${c.type}: ${c.text.slice(0, 160)}`);
  const unlabelled = scheduleRows.filter((r) => !r.role).map((r) => r.shipment);
  const squashed = await overflowingCells(page, ".sheet table.t td");
  note("schedule-windows", {
    movements: movements.length,
    shipments: scheduleShipments,
    renderedRows: scheduleRows.length,
    roles: [...new Set(scheduleRows.map((r) => r.role))],
    transitWindows,
    crossDockRows: countRole(scheduleRows, "Cross-dock"),
    lastMileWindows,
    lastMileRows: countRole(scheduleRows, "Last mile"),
    count: scheduleCount,
    squashed,
    keyWarnings,
  });
  await shot(page, "10b-schedule-windows");
  if (movements.length <= scheduleShipments) {
    problem(
      `Schedule served ${movements.length} rows for ${scheduleShipments} shipments: no booking reports more than one window`,
    );
  }
  if (scheduleRows.length !== movements.length) {
    problem(`Schedule renders ${scheduleRows.length} rows for the ${movements.length} the API served`);
  }
  if (unlabelled.length) problem(`Schedule rows without a stop type: ${unlabelled.join(", ")}`);
  if (!transitWindows) problem("no transit window in the schedule: the multi-window rows are untested");
  else if (countRole(scheduleRows, "Cross-dock") !== transitWindows) {
    problem(
      `Schedule shows ${countRole(scheduleRows, "Cross-dock")} Cross-dock rows for ${transitWindows} transit windows`,
    );
  }
  if (countRole(scheduleRows, "Last mile") !== lastMileWindows) {
    problem(
      `Schedule shows ${countRole(scheduleRows, "Last mile")} Last mile rows for ${lastMileWindows} last miles`,
    );
  }
  // A last mile ends at the customer: the row has to name them, not just the
  // hub the van left from.
  const lastMile = movements.find((m) => m.role === "last_mile" && m.customer_label);
  if (lastMile) {
    const row = scheduleRows.find((r) => r.role === "Last mile" && r.shipment === lastMile.shipment_id);
    if (!row) problem(`${lastMile.shipment_id} has a last mile in the schedule but no Last mile row on screen`);
    else if (!row.text.includes(lastMile.customer_label)) {
      problem(`${lastMile.shipment_id}'s Last mile row does not name its customer: ${row.text.slice(0, 120)}`);
    }
  }
  // The count has to read as what it counts.
  if (!scheduleCount.includes(`${movements.length} booked windows`) || !scheduleCount.includes(`${scheduleShipments} shipments`)) {
    problem(
      `the Schedule count does not state ${movements.length} windows over ${scheduleShipments} shipments: ${scheduleCount}`,
    );
  }
  if (keyWarnings.length) problem(`Schedule logs a React key warning: ${keyWarnings.join(" | ")}`);
  if (squashed.length) {
    problem(`${squashed.length} Schedule cells are squeezed past their column: ${squashed.slice(0, 3).join(" | ")}`);
  }
  // A schedule row names its shipment, and opens it in the worklist.
  if (scheduleRows.length) {
    await page.locator(".sheet table.t tbody tr.row").first().click();
    await page.waitForTimeout(800);
    const openedFromSchedule = await detailId();
    if (openedFromSchedule !== scheduleRows[0].shipment) {
      problem(`the schedule row for ${scheduleRows[0].shipment} opened ${openedFromSchedule}`);
    }
    await closeDetail();
  }

  // What-if with a hypothetical closure over cargo that is standing still:
  // trapped cargo never re-routes, so the scenario's totals are the only
  // place it can be seen — the result has to say so.
  const runScenario = async () => {
    const response = page.waitForResponse((r) => r.url().includes("/api/commands/whatif"), { timeout: 120000 });
    await page.click(".sheet button:has-text('Run scenario')");
    const body = await (await response).json().catch(() => null);
    await page.waitForSelector(".sheet .cmp, .sheet .problem", { timeout: 120000 });
    return body;
  };
  await navTo("What-if");
  await field("Facility").selectOption(closedId);
  await field("Days").fill("7");
  await page.click(".sheet button:has-text('Add to scenario')");
  await vetPanel(page, ".sheet", "What-if · one change queued");
  // Whose goods stand at the hub the scenario shuts, at the moment it runs:
  // exactly the cargo that hypothesis strands, so exactly what the scenario
  // owes a report on. Read fresh — the live closure has been ended and its
  // traps released since `standing` was taken.
  const standingAtFork = await standingAt(closedId);
  const forkBody = await runScenario();
  await shot(page, "11-whatif");
  await vetPanel(page, ".sheet", "What-if · scenario result");
  if (ISO.test((await text(".sheet")) ?? "")) problem("the what-if result shows raw ISO timestamps");
  const forkError = await text(".sheet .problem");
  if (forkError) problem(`closing ${closedId} as a what-if failed: ${forkError.slice(0, 160)}`);
  // The banner is the ONLY place a scenario can report cargo it would strand
  // (nothing re-routes it, so it never appears as a change). What the sheet
  // shows is checked against the answer the API actually gave.
  const forkTrapped = (forkBody?.reopts ?? []).flatMap((r) => r.trapped ?? []);
  const trappedBanner = await text(".sheet .banner");
  const unreported = standingAtFork.filter((id) => !forkTrapped.some((t) => t.shipment_id === id));
  note("whatif-trapped", {
    hypothesis: `close ${closedId} 7d`,
    liveClosureTrapped: standing,
    standingAtFork,
    forkTrapped: forkTrapped.map((t) => `${t.shipment_id}@${t.facility_id}`),
    unreported,
    banner: trappedBanner,
  });
  if (forkTrapped.length) {
    if (!trappedBanner) problem(`the scenario strands ${forkTrapped.length} shipment(s) but the sheet shows no trapped banner`);
    else {
      if (!new RegExp(`^${forkTrapped.length} shipments? would be trapped`).test(trappedBanner)) {
        problem(`the what-if trapped banner reads "${trappedBanner}" for ${forkTrapped.length} stranded`);
      }
      if (!/trapped at .+ — manual clearing required/.test(trappedBanner)) {
        problem(`the what-if trapped banner does not say where: ${trappedBanner}`);
      }
    }
  } else if (trappedBanner) {
    problem(`the scenario stranded nothing, but the sheet shows a trapped banner: ${trappedBanner}`);
  } else if (!forkError && !/No cargo would be trapped/.test((await text(".sheet")) ?? "")) {
    problem("the scenario stranded nothing, and the sheet does not say so");
  }
  // A scenario that strands cargo and reports none is the worst answer the
  // preview can give: the operator reads a clean plan for a network that is
  // about to strand goods. The same closure, run for real, trapped exactly
  // these (see "after-disrupt"), so the scenario owes an answer for every one.
  if (unreported.length) {
    problem(
      `the scenario closes ${closedId} over ${unreported.join(", ")}, which stand there, but reports them stranded nowhere`,
    );
  }
  // Removing the change empties the scenario and takes its result with it.
  await page.click(".sheet .chipx button");
  await page.waitForTimeout(300);
  const emptied = {
    chips: await page.$$eval(".sheet .chipx", (all) => all.length),
    result: !!(await page.$(".sheet .cmp")),
    runDisabled: await page.$eval(".sheet .btn.primary", (b) => b.disabled),
  };
  note("whatif-emptied", emptied);
  if (emptied.chips || emptied.result) problem("removing the only change left the scenario or its result on screen");
  if (!emptied.runDisabled) problem("an empty scenario can still be run");

  // History: the log reads cleanly, and scrubbing back turns the whole
  // interface read-only at that moment.
  await navTo("History");
  await page.waitForSelector(".sheet table.t tbody tr", { timeout: 20000 });
  await page.locator(".sheet .scrub").focus();
  await page.keyboard.press("ArrowLeft");
  await page.waitForSelector(".replaybar", { timeout: 10000 });
  await page.waitForTimeout(1500);
  await vetPanel(page, ".sheet", "History · one notch back from live");
  const slider = page.locator(".replaybar .scrub");
  const sliderBefore = (await slider.boundingBox()).width;
  await slider.focus();
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(2500);
  const sliderAfter = (await slider.boundingBox()).width;
  note("replay-slider-stability", { sliderBefore, sliderAfter });
  if (Math.abs(sliderAfter - sliderBefore) > 2) problem(`the replay slider resized on scrub (${sliderBefore} -> ${sliderAfter})`);
  await navTo("Shipments");
  await page.waitForTimeout(1500);
  diag = await mapDiagnostics(page);
  if (diag.markerCount === 0) problem("two replay notches back from live blanks the map");
  const backToLiveClear = await clearAt(".replaybar .btn");
  if (backToLiveClear !== "clear") problem(`something covers Back to live: ${backToLiveClear}`);
  // The bar is a row of its own: it must not sit on top of the panels.
  const barOverPanels = await page.evaluate(() => {
    const bar = document.querySelector(".replaybar").getBoundingClientRect();
    return [...document.querySelectorAll(".lp, .rp")]
      .map((p) => p.getBoundingClientRect())
      .some((r) => r.top < bar.bottom - 1);
  });
  if (barOverPanels) problem("the replay bar overlaps the side panels");
  const readOnly = {
    newShipmentDisabled: await page.$eval(".top-right .btn", (b) => b.disabled),
    worklistCommands: await page.$$eval(".lp .head .btn, .lp .plan .btn", (all) => all.map((b) => b.textContent.trim())),
    mark: await text(".top-right .st"),
  };
  note("replay-read-only", readOnly);
  if (!readOnly.newShipmentDisabled) problem("New shipment is enabled inside a replay");
  if (readOnly.worklistCommands.length) problem(`the worklist offers ${readOnly.worklistCommands.join(", ")} inside a replay`);
  if (readOnly.mark !== "History") problem(`the top bar reads ${readOnly.mark} inside a replay`);
  await shot(page, "13a-replay");
  await vetPanel(page, ".replaybar", "replay bar · two notches back from live");
  await vetPanel(page, ".lp", "worklist · two notches back from live");
  // Trapped cargo READ in history. The alarm still stands — the cargo really
  // was stuck at that moment — but the sentence under it must not send the
  // operator to a Cancel shipment button that a replay does not have.
  // This can legitimately find nothing to look at: a world whose closures are
  // stamped at the log's LAST timestamp has no replayed stamp at which
  // anything is trapped. It says so rather than passing quietly, and starts
  // asserting the moment a world separates its closure from its head in time.
  if (trappedCargo.length) {
    const stuck = trappedCargo[0];
    await showAll();
    if (await rowOf(stuck.id).count()) {
      await selectRow(stuck.id);
      await page.waitForTimeout(1500);
      const replayTrapped = {
        banner: await text(".rp .banner"),
        commands: await page.$$eval(".rp .actions button", (all) => all.map((b) => b.textContent.trim())),
      };
      if (!replayTrapped.banner) {
        note("trapped-banner-in-replay", { skipped: `${stuck.id} is not trapped at this replayed stamp` });
      } else {
        note("trapped-banner-in-replay", { id: stuck.id, commands: replayTrapped.commands, banner: replayTrapped.banner.slice(0, 180) });
        if (/Cancel shipment below/i.test(replayTrapped.banner)) {
          problem(
            `the trapped banner sends the operator to Cancel shipment inside a replay, where there is no ` +
              `such button: ${replayTrapped.banner.slice(0, 160)}`,
          );
        }
        await shot(page, "13b-trapped-in-replay");
      }
      if (replayTrapped.commands.length) {
        problem(`the detail panel offers ${replayTrapped.commands.join(", ")} inside a replay`);
      }
      await vetPanel(page, ".rp", `detail · ${stuck.id} (in replay, read-only)`);
      await closeDetail();
    } else {
      note("trapped-banner-in-replay", { skipped: `${stuck.id} does not exist at this replayed stamp` });
    }
  }
  // A facility panel under a replay is a READING of that facility as it was.
  // Nothing may be disrupted, resized or added from inside history — the same
  // rule the shipment detail's actions already follow.
  await navTo("Network");
  const networkCommands = await page.$$eval(".lp .head .btn", (all) => all.map((b) => b.textContent.trim()));
  if (networkCommands.length) problem(`the Network view offers ${networkCommands.join(", ")} inside a replay`);
  await page.locator(".lp .head .tabs .tab", { hasText: /^Facilities/ }).click();
  const replayFacility = await text(".lp tr.row .id");
  if (!replayFacility) {
    note("replay-facility", { skipped: "no facility exists at this replay stamp" });
  } else {
    await openFacility(replayFacility);
    const replayControls = await page.evaluate(() => {
      const panel = document.querySelector(".rp");
      return {
        buttons: [...panel.querySelectorAll("button:not(.x):not(.link)")].map((b) => b.textContent.trim()),
        inputs: panel.querySelectorAll("input, select").length,
        footer: !!panel.querySelector(".actions"),
      };
    });
    note("replay-facility", { facility: replayFacility, ...replayControls });
    await vetPanel(page, ".rp", `facility · ${replayFacility} (in replay, read-only)`);
    await shot(page, "33-replay-facility");
    if (replayControls.buttons.length) problem(`the facility panel offers ${replayControls.buttons.join(", ")} inside a replay`);
    if (replayControls.footer) problem("the facility panel keeps its command footer inside a replay");
    if (replayControls.inputs) problem(`the facility panel keeps ${replayControls.inputs} editable fields inside a replay`);
    await closeDetail();
  }
  await page.locator(".lp .head .tabs .tab", { hasText: /^Disruptions/ }).click();
  await page.waitForTimeout(300);
  const replayDisruptionCommands = await page.$$eval(".lp table.t button:not(.link)", (all) => all.map((b) => b.textContent.trim()));
  if (replayDisruptionCommands.length) problem(`the disruptions table offers ${replayDisruptionCommands.join(", ")} inside a replay`);
  // A what-if under a replay must run AT the replayed time.
  const replayStamp = (await text(".replaybar .m")) ?? "";
  const replayTime = (replayStamp.match(/[A-Z][a-z]{2} \d+ · \d{2}:\d{2}/) || [""])[0];
  await navTo("What-if");
  await field("Change").selectOption("spike");
  await page.click(".sheet button:has-text('Add to scenario')");
  await runScenario();
  const forkStamp = (await text(".sheet .cmp")) ? ((await text(".sheet .two > .pad:last-child > .micro")) ?? "") : "";
  note("whatif-in-replay", { replayTime, forkStamp, error: await text(".sheet .problem") });
  if (!replayTime || !forkStamp.includes(replayTime)) {
    problem(`what-if under a replay at ${replayTime} ran at a different time: ${forkStamp || (await text(".sheet .problem"))}`);
  }
  await vetPanel(page, ".sheet", "What-if · in replay");
  // The log's first moment: an empty worklist is a state, not a blank panel.
  await navTo("Shipments");
  await slider.focus();
  await page.keyboard.press("Home");
  await page.waitForTimeout(2500);
  diag = await mapDiagnostics(page);
  note("replay-start", { markerCount: diag.markerCount });
  await shot(page, "13-replay-start");
  await vetPanel(page, ".replaybar", "replay bar · at the log start");
  await vetPanel(page, ".lp", "worklist · replayed to the log start");
  const emptyWorklist = {
    rows: await page.$$eval(".lp tr.row", (rows) => rows.length),
    says: (await text(".lp td.empty")) ?? "",
  };
  note("empty-worklist", emptyWorklist);
  if (emptyWorklist.rows === 0 && emptyWorklist.says === "") {
    problem("the worklist is empty at this point in the log and says nothing at all");
  }
  await page.click(".replaybar .btn");
  await page.waitForTimeout(2000);
  diag = await mapDiagnostics(page);
  if (diag.markerCount === 0) problem("returning to live left the map empty");
  if (await page.$(".replaybar")) problem("still in replay after Back to live");
  if ((await text(".top-right .st")) !== "Live") problem("the top bar does not read Live after Back to live");

  // Manual clearing — the only path the system offers for trapped cargo:
  // cancelling releases what it holds, the row leaves the worklist and the
  // hub stops calling itself trapped. This DRIVES the world, so it runs last.
  if (trappedCargo.length) {
    const stuck = trappedCargo[0];
    await selectRow(stuck.id);
    await page.waitForSelector(".rp .banner", { timeout: 20000 });
    await dismissToast();
    await cancelOpenShipment();
    const clearToast = await toastText();
    const stillListed = await rowOf(stuck.id).count();
    const [hubNow] = await hubStates([stuck.origin_facility_id]);
    const hubStillTrapped = !!hubNow.present && hubNow.classes.includes("trapped");
    // What is stuck there NOW, not at load: the run books shipments of its own,
    // and one whose origin is the shut hub is trapped the moment it is booked.
    // The hub must agree with the read model either way.
    const trappedThereNow = (await api("/api/map")).shipments
      .filter((s) => s.trapped && s.origin_facility_id === stuck.origin_facility_id)
      .map((s) => s.id);
    note("clear-trapped-by-cancelling", {
      id: stuck.id,
      clearToast,
      stillListed,
      hubStillTrapped,
      trappedThereNow,
    });
    if (stillListed) problem(`the cancelled trapped shipment ${stuck.id} is still in the worklist`);
    if (!/reservations are released/.test(clearToast)) {
      problem(`clearing trapped cargo does not report the release: ${clearToast}`);
    }
    if (!trappedThereNow.length && hubStillTrapped) {
      problem(`${stuck.origin_facility_id} still shows trapped cargo after the last shipment stuck there was cleared`);
    }
    if (trappedThereNow.length && !hubStillTrapped) {
      problem(
        `${trappedThereNow.join(", ")} is trapped at ${stuck.origin_facility_id}, but the hub no longer says so`,
      );
    }
    await shot(page, "26-after-clearing");
    await vetPanel(page, ".lp", "worklist · after the trapped cargo was cleared");
  }

} catch (err) {
  report.fatal = String(err.stack || err);
  await shot(page, "99-fatal").catch(() => {});
}

// Notices, errors and resizes: a standing error must never cover the controls
// it is about, Escape closes the topmost thing first, and the map re-fits to a
// resized window unless the operator has moved the camera.
async function layoutChecks(facilityId) {
  armed.disrupt500 = true;
  await page.route("**/api/commands/disrupt", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ detail: "synthetic failure: ".padEnd(260, "x") }) }),
  );
  await openFacility(facilityId);
  await page.click(".rp .actions .btn.danger");
  await page.click(".rp .actions button:has-text('Confirm close?')");
  await page.waitForSelector(".toast.error", { timeout: 15000 }).catch(() => null);
  await page.waitForTimeout(600);
  await page.unroute("**/api/commands/disrupt");
  armed.disrupt500 = false;
  const commandClear = await clearAt(".rp .actions .btn.danger");
  const dismissClear = await clearAt(".toast button");
  note("error-toast-vs-controls", { toast: !!(await page.$(".toast.error")), commandClear, dismissClear });
  if (!(await page.$(".toast.error"))) problem("a failed command raised no error");
  if (commandClear !== "clear") problem(`an error toast covers the facility panel's commands (${commandClear})`);
  if (dismissClear !== "clear") problem(`the error's dismiss is unreachable (${dismissClear})`);
  if (await page.$(".toast")) await vetPanel(page, ".toast", "toast · long error");
  await vetPanel(page, ".rp", `facility · ${facilityId}, error toast standing`);
  await shot(page, "39-error-toast");
  // Escape dismisses the error first, then closes what is open under it.
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  if (await page.$(".toast.error")) problem("Escape did not dismiss the standing error");
  if (!(await page.$(".rp"))) problem("Escape closed the facility panel along with the error");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  if (await page.$(".rp")) problem("Escape did not close the facility panel");
  await navTo("Shipments");
  // A window resize re-fits the map — but only when the camera is still at
  // our fit. FIT first (the camera becomes ours), then resize: hubs in view.
  await page.click(".map-controls button:has-text('FIT')");
  await page.waitForTimeout(400);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(1200);
  const afterResize = await hubsOutOfSight(page);
  const attribAfterResize = await attributionCovered(page);
  note("resize-refit", { ...afterResize, attributionCoveredBy: attribAfterResize });
  await shot(page, "40-resized-1280");
  if (afterResize.underPanel.length) problem(`hubs under a panel after a resize to 1280×800: ${afterResize.underPanel.join(",")}`);
  if (afterResize.offCanvas.length) problem(`hubs outside the map canvas after a resize to 1280×800: ${afterResize.offCanvas.join(",")}`);
  if (afterResize.underCard.length) problem(`hubs under a floating card after a resize to 1280×800: ${afterResize.underCard.join(",")}`);
  if (attribAfterResize.length) problem(`the map attribution is covered at 1280×800 by ${attribAfterResize.join(", ")}`);
  await vetPanel(page, ".top", "top bar · 1280×800");
  await vetPanel(page, ".lp", "worklist · 1280×800");
  await page.setViewportSize({ width: WIDTH, height: HEIGHT });
  await page.waitForTimeout(1200);
  // And the other half of the contract: a camera the operator moved SURVIVES
  // a resize.
  const canvasBox = await page.locator(".map-canvas").boundingBox();
  await page.mouse.move(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2);
  await page.mouse.wheel(0, -400);
  await page.waitForTimeout(900);
  const cameraBefore = await page.evaluate(() => ({
    zoom: window.__nodalMap.getZoom(),
    lng: window.__nodalMap.getCenter().lng,
  }));
  await page.setViewportSize({ width: WIDTH - 200, height: HEIGHT - 100 });
  await page.waitForTimeout(1200);
  const cameraAfter = await page.evaluate(() => ({
    zoom: window.__nodalMap.getZoom(),
    lng: window.__nodalMap.getCenter().lng,
  }));
  note("resize-preserves-user-camera", { cameraBefore, cameraAfter });
  if (Math.abs(cameraAfter.zoom - cameraBefore.zoom) > 0.05) {
    problem(`a resize discarded the operator's camera (${cameraBefore.zoom} -> ${cameraAfter.zoom})`);
  }
  await page.setViewportSize({ width: WIDTH, height: HEIGHT });
  await page.waitForTimeout(800);
  await page.click(".map-controls button:has-text('FIT')");
  await page.waitForTimeout(600);
}

// The harness provokes a handful of failed requests itself — the wrong-token
// probe at the connect screen, the synthetic 500 the disruption intercept
// fulfils, and the 409 a commit naming the wrong plan earns. Every other
// 4xx/5xx is a real broken request and fails the run; matching by path AND
// status keeps a genuine 401 or 500 elsewhere visible.
for (const failure of report.failedRequests) {
  if (failure.provoked) continue; // tagged at record time, inside its armed window
  problem(`failed request: ${failure.status} ${failure.url}`);
}

fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
console.log("CONSOLE:", JSON.stringify(report.console));
console.log("PAGE ERRORS:", JSON.stringify(report.pageErrors));
console.log("FAILED REQUESTS:", JSON.stringify(report.failedRequests));
console.log("PROBLEMS:", JSON.stringify(report.problems));
if (report.fatal) console.log("FATAL:", report.fatal);
await browser.close();
process.exit(report.problems.length || report.fatal || report.pageErrors.length ? 1 : 0);
