import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUTPUT_PATH = path.join(ROOT, "assets", "activity.svg");

const USERNAME = process.env.GITHUB_USERNAME || "firnassw";
const TOKEN = process.env.GITHUB_TOKEN || "";

const PALETTE_LANGS = ["#34c797", "#ff9ec4", "#b59f79", "#faf5ec", "#00684a"];
const LEVEL_COLORS = [
  { fill: "#131d19", stroke: "#263830" },
  { fill: "#0d3b2c", stroke: "#134e3a" },
  { fill: "#00684a", stroke: "#007a56" },
  { fill: "#34c797", stroke: "#34c797" },
  { fill: "#ff9ec4", stroke: "#ff9ec4" },
];

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

function esc(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function levelToIndex(level) {
  if (typeof level === "number") return Math.max(0, Math.min(4, level));
  switch (level) {
    case "FIRST_QUARTILE":
      return 1;
    case "SECOND_QUARTILE":
      return 2;
    case "THIRD_QUARTILE":
      return 3;
    case "FOURTH_QUARTILE":
      return 4;
    default:
      return 0;
  }
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      "User-Agent": "firnassw-profile-activity-generator",
      Accept: "application/json",
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} for ${url}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

async function fetchViaGraphQL() {
  const query = `
    query($login: String!) {
      user(login: $login) {
        contributionsCollection {
          contributionCalendar {
            totalContributions
            weeks {
              contributionDays {
                date
                contributionCount
                contributionLevel
              }
            }
          }
        }
        repositories(first: 100, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) {
          totalCount
          nodes {
            isPrivate
            stargazerCount
            languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
              edges {
                size
                node {
                  name
                }
              }
            }
          }
        }
      }
    }
  `;

  const data = await fetchJson("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables: { login: USERNAME } }),
  });

  if (data.errors?.length) {
    throw new Error(`GraphQL error: ${JSON.stringify(data.errors)}`);
  }

  const user = data.data.user;
  // GraphQL totalCount disagrees with the profile's repo count; REST public_repos matches it.
  const restUser = await fetchJson(`https://api.github.com/users/${USERNAME}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  const calendar = user.contributionsCollection.contributionCalendar;
  const days = [];
  for (const week of calendar.weeks) {
    for (const day of week.contributionDays) {
      days.push({
        date: day.date,
        count: day.contributionCount,
        level: levelToIndex(day.contributionLevel),
      });
    }
  }

  const langTotals = new Map();
  let totalStars = 0;
  // The Actions token ignores privacy: PUBLIC, so filter here.
  for (const repo of user.repositories.nodes.filter((r) => !r.isPrivate)) {
    totalStars += repo.stargazerCount || 0;
    for (const edge of repo.languages.edges) {
      const name = edge.node.name;
      langTotals.set(name, (langTotals.get(name) || 0) + edge.size);
    }
  }

  return {
    totalContributions: calendar.totalContributions,
    days,
    publicRepos: restUser.public_repos ?? user.repositories.totalCount,
    totalStars,
    langTotals,
  };
}

async function fetchViaPublicFallback() {
  const contribRes = await fetchJson(
    `https://github-contributions-api.jogruber.de/v4/${USERNAME}?y=last`
  );

  const days = (contribRes.contributions || [])
    .map((d) => ({
      date: d.date,
      count: Number(d.count) || 0,
      level: levelToIndex(d.level),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  let publicRepos = 23;
  let totalStars = 1;
  const langTotals = new Map();

  try {
    const [userRes, reposRes] = await Promise.all([
      fetchJson(`https://api.github.com/users/${USERNAME}`),
      fetchJson(`https://api.github.com/users/${USERNAME}/repos?per_page=100&type=owner&sort=updated`),
    ]);
    const ownRepos = (Array.isArray(reposRes) ? reposRes : []).filter((r) => !r.fork);
    publicRepos = userRes.public_repos ?? ownRepos.length;
    totalStars = ownRepos.reduce((sum, r) => sum + (r.stargazers_count || 0), 0);
    for (const r of ownRepos) {
      if (r.language) {
        langTotals.set(r.language, (langTotals.get(r.language) || 0) + Math.max(1, r.size || 1));
      }
    }
  } catch {
    // Graceful fallback if unauthenticated GitHub REST quota is temporarily exhausted locally.
    langTotals.set("TypeScript", 60);
    langTotals.set("HTML", 17);
    langTotals.set("Python", 10);
    langTotals.set("JavaScript", 7);
    langTotals.set("CSS", 6);
  }

  const totalContributions =
    typeof contribRes.total?.lastYear === "number"
      ? contribRes.total.lastYear
      : days.reduce((s, d) => s + d.count, 0);

  return {
    totalContributions,
    days,
    publicRepos,
    totalStars,
    langTotals,
  };
}

function computeStats(days) {
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  const activeDays = sorted.filter((d) => d.count > 0).length;

  let longestStreak = 0;
  let running = 0;
  for (const d of sorted) {
    if (d.count > 0) {
      running += 1;
      if (running > longestStreak) longestStreak = running;
    } else {
      running = 0;
    }
  }

  let currentStreak = 0;
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    if (sorted[i].count > 0) {
      currentStreak += 1;
    } else if (i === sorted.length - 1) {
      // Allow today to still have 0 commits if yesterday kept the streak alive.
      continue;
    } else {
      break;
    }
  }

  return { sorted, activeDays, longestStreak, currentStreak };
}

function buildWeeks(sortedDays) {
  if (!sortedDays.length) return [];
  const firstDate = new Date(`${sortedDays[0].date}T00:00:00Z`);
  const leadEmpty = firstDate.getUTCDay();
  const padded = [];
  for (let i = 0; i < leadEmpty; i += 1) {
    padded.push(null);
  }
  for (const d of sortedDays) {
    padded.push(d);
  }
  while (padded.length % 7 !== 0) {
    padded.push(null);
  }

  const weeks = [];
  for (let i = 0; i < padded.length; i += 7) {
    weeks.push(padded.slice(i, i + 7));
  }
  return weeks.slice(-53);
}

function computeTopLanguages(langTotals) {
  const entries = [...langTotals.entries()].sort((a, b) => b[1] - a[1]);
  const totalBytes = entries.reduce((s, [, v]) => s + v, 0);
  if (totalBytes <= 0 || entries.length === 0) {
    return [{ name: "TypeScript", pct: 100, color: PALETTE_LANGS[0] }];
  }

  const top = entries.slice(0, 5);
  const topSum = top.reduce((s, [, v]) => s + v, 0);
  const raw = top.map(([name, val]) => ({
    name,
    exact: (val / topSum) * 100,
  }));

  const floored = raw.map((item) => Math.floor(item.exact));
  let remainder = 100 - floored.reduce((a, b) => a + b, 0);
  const order = raw
    .map((item, idx) => ({ idx, frac: item.exact - floored[idx] }))
    .sort((a, b) => b.frac - a.frac);
  for (let i = 0; i < remainder; i += 1) {
    floored[order[i % order.length].idx] += 1;
  }

  return raw
    .map((item, idx) => ({
      name: item.name,
      pct: floored[idx],
      color: PALETTE_LANGS[idx % PALETTE_LANGS.length],
    }))
    .filter((lang) => lang.pct > 0);
}

function formatUpdatedDate(days) {
  const latest = days.length ? days[days.length - 1].date : new Date().toISOString().slice(0, 10);
  const [y, m, d] = latest.split("-").map(Number);
  return `${MONTHS[(m - 1) % 12]} ${String(d).padStart(2, "0")}, ${y}`;
}

async function main() {
  const raw = TOKEN ? await fetchViaGraphQL() : await fetchViaPublicFallback();
  const { sorted, activeDays, longestStreak, currentStreak } = computeStats(raw.days);
  const weeks = buildWeeks(sorted);
  const topLangs = computeTopLanguages(raw.langTotals);
  const updatedStr = formatUpdatedDate(sorted);

  const bricolageB64 = fs.readFileSync(path.join(__dirname, "fonts", "bricolage.woff2")).toString("base64");
  const jbmonoB64 = fs.readFileSync(path.join(__dirname, "fonts", "jbmono.woff2")).toString("base64");

  const statusText = `@${USERNAME.toUpperCase()} · UPDATED ${updatedStr}`;
  const statusDotCx = (1216 - statusText.length * 8.35 - 18).toFixed(1);

  const streakLabel = currentStreak > 0 ? "CURRENT STREAK" : "LONGEST STREAK";
  const streakBig = `${currentStreak > 0 ? currentStreak : longestStreak}d`;
  const streakSub = currentStreak > 0 ? `Best · ${longestStreak} days` : "Last 12 months";

  const reposSub =
    raw.totalStars > 0
      ? `${raw.totalStars} star${raw.totalStars === 1 ? "" : "s"} earned`
      : `${raw.publicRepos} open repositories`;

  // Top Languages horizontal segmented bar (x=784..1192, width=408, y=264, h=12, rx=6)
  const barX = 784;
  const barW = 408;
  let segCursor = barX;
  const langBarRects = topLangs
    .map((lang, idx) => {
      const w = idx === topLangs.length - 1 ? barX + barW - segCursor : Math.max(4, Math.round((lang.pct / 100) * barW));
      const rect = `<rect x="${segCursor}" y="264" width="${w}" height="12" fill="${lang.color}"/>`;
      segCursor += w;
      return rect;
    })
    .join("");

  const legendCoords = [
    { x: 784, y: 302 },
    { x: 924, y: 302 },
    { x: 1064, y: 302 },
    { x: 784, y: 325 },
    { x: 924, y: 325 },
  ];
  const langLegend = topLangs
    .map((lang, idx) => {
      const pos = legendCoords[idx];
      return (
        `<circle cx="${pos.x + 4.5}" cy="${pos.y - 4}" r="4.5" fill="${lang.color}"/>` +
        `<text x="${pos.x + 15}" y="${pos.y}" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-size="11.5" fill="#faf5ec">${esc(lang.name)} <tspan fill="#9aa69f">${lang.pct}%</tspan></text>`
      );
    })
    .join("");

  // Heatmap grid (53 weeks x 7 days)
  const cell = 14.5;
  const pitchX = 20.5;
  const pitchY = 18.5;
  const xStart = 99.5;
  const yStart = 420.0;

  // Closed serpentine Pac-Man & Ghosts loop along heatmap cell centers
  const DURATION = 20;
  const PHASE = 2.2;
  const maxCol = Math.max(2, weeks.length - 1);
  const gridCenterX = (col) => Number((xStart + col * pitchX + cell / 2).toFixed(2));
  const gridCenterY = (row) => Number((yStart + row * pitchY + cell / 2).toFixed(2));

  const gridCorners = [
    [0, 0, 0],
    [maxCol, 0, 90],
    [maxCol, 2, 180],
    [2, 2, 90],
    [2, 4, 0],
    [maxCol, 4, 90],
    [maxCol, 6, 180],
    [0, 6, -90],
  ];

  const corners = gridCorners.map(([col, row, nextAngle]) => ({
    col,
    row,
    x: gridCenterX(col),
    y: gridCenterY(row),
    nextAngle,
  }));

  const cumDist = [0];
  for (let i = 0; i < corners.length; i += 1) {
    const a = corners[i];
    const b = corners[(i + 1) % corners.length];
    cumDist.push(cumDist[i] + Math.hypot(b.x - a.x, b.y - a.y));
  }
  const pathLen = cumDist[corners.length];

  function distanceAlongPath(col, row) {
    for (let i = 0; i < corners.length; i += 1) {
      const a = corners[i];
      const b = corners[(i + 1) % corners.length];
      if (a.row === b.row && row === a.row) {
        const minC = Math.min(a.col, b.col);
        const maxC = Math.max(a.col, b.col);
        if (col >= minC && col <= maxC) {
          return cumDist[i] + Math.abs(col - a.col) * pitchX;
        }
      } else if (a.col === b.col && col === a.col) {
        const minR = Math.min(a.row, b.row);
        const maxR = Math.max(a.row, b.row);
        if (row >= minR && row <= maxR) {
          return cumDist[i] + Math.abs(row - a.row) * pitchY;
        }
      }
    }
    return null;
  }

  let pacKeyframes = `@keyframes pac-move{`;
  let ghostKeyframes = `@keyframes ghost-move{`;
  for (let i = 0; i < corners.length; i += 1) {
    const c = corners[i];
    const pct = ((cumDist[i] / pathLen) * 100).toFixed(3);
    const angle = c.nextAngle;
    if (i === 0) {
      pacKeyframes += `0%{transform:translate(${c.x}px,${c.y}px) rotate(${angle}deg)}`;
      ghostKeyframes += `0%{transform:translate(${c.x}px,${c.y}px)}`;
    } else {
      const prevAngle = corners[i - 1].nextAngle;
      const snapPct = (Number(pct) + 0.01).toFixed(3);
      pacKeyframes += `${pct}%{transform:translate(${c.x}px,${c.y}px) rotate(${prevAngle}deg)}`;
      pacKeyframes += `${snapPct}%{transform:translate(${c.x}px,${c.y}px) rotate(${angle}deg)}`;
      ghostKeyframes += `${pct}%{transform:translate(${c.x}px,${c.y}px)}`;
    }
  }
  const lastAngle = corners[corners.length - 1].nextAngle;
  pacKeyframes += `99.99%{transform:translate(${corners[0].x}px,${corners[0].y}px) rotate(${lastAngle}deg)}100%{transform:translate(${corners[0].x}px,${corners[0].y}px) rotate(0deg)}}`;
  ghostKeyframes += `100%{transform:translate(${corners[0].x}px,${corners[0].y}px)}}`;

  function buildGhost(cls, color, delay) {
    return (
      `<g class="${cls}" style="animation-delay:${delay}s">` +
      `<path d="M-7.5 8 L-7.5 -0.5 A7.5 7.5 0 0 1 7.5 -0.5 L7.5 8 L5 5.2 L2.5 8 L0 5.2 L-2.5 8 L-5 5.2 Z" fill="${color}"/>` +
      `<circle cx="-2" cy="-2" r="2.2" fill="#faf5ec"/>` +
      `<circle cx="3.5" cy="-2" r="2.2" fill="#faf5ec"/>` +
      `<circle cx="-1.3" cy="-2" r="1.1" fill="#131d19"/>` +
      `<circle cx="4.2" cy="-2" r="1.1" fill="#131d19"/>` +
      `</g>`
    );
  }

  let monthLabelsSvg = "";
  let prevMonth = -1;
  let prevLabelCol = -10;
  let cellsSvg = "";

  weeks.forEach((week, colIdx) => {
    const firstValid = week.find((d) => d !== null);
    if (firstValid) {
      const monthIdx = Number(firstValid.date.slice(5, 7)) - 1;
      if (monthIdx !== prevMonth && colIdx - prevLabelCol >= 3) {
        const mx = (xStart + colIdx * pitchX).toFixed(1);
        monthLabelsSvg += `<text x="${mx}" y="409" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-size="10.5" letter-spacing="0.06em" fill="#7d8c83">${MONTHS[monthIdx]}</text>`;
        prevMonth = monthIdx;
        prevLabelCol = colIdx;
      } else if (monthIdx !== prevMonth) {
        prevMonth = monthIdx;
      }
    }

    // Columns fade in left to right; the group's opacity stacks with the cells' own animations.
    cellsSvg += `<g class="col-in" style="animation-delay:${(0.9 + colIdx * 0.025).toFixed(3)}s">`;
    week.forEach((day, rowIdx) => {
      if (!day) return;
      const cx = (xStart + colIdx * pitchX).toFixed(1);
      const cy = (yStart + rowIdx * pitchY).toFixed(1);
      const style = LEVEL_COLORS[day.level] || LEVEL_COLORS[0];
      const dist = distanceAlongPath(colIdx, rowIdx);
      let cls = "";
      let extraStyle = "";
      if (dist !== null) {
        const tHit = (dist / pathLen) * DURATION;
        const rawDelay = (((tHit - PHASE) % DURATION) + DURATION) % DURATION;
        const delay = (rawDelay === 0 ? -DURATION : rawDelay - DURATION).toFixed(2);
        cls = ' class="c-eat"';
        extraStyle = ` style="animation-delay:${delay}s"`;
      } else if (day.level >= 3) {
        cls = day.level === 4 ? ' class="c-peak"' : ' class="c-hi"';
        const delay = (-((colIdx * 0.19 + rowIdx * 0.37) % 3.6)).toFixed(2);
        extraStyle = ` style="animation-delay:${delay}s"`;
      }
      cellsSvg += `<rect${cls} x="${cx}" y="${cy}" width="${cell}" height="${cell}" rx="3.5" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1"${extraStyle}/>`;
    });
    cellsSvg += `</g>`;
  });

  // Heatmap legend on right edge (aligned flush to x=1192, y=385)
  const legendStartX = 1080;
  const heatmapLegendSquares = LEVEL_COLORS.map((lvl, idx) => {
    const lx = legendStartX + idx * 15;
    return `<rect x="${lx}" y="376" width="11" height="11" rx="3" fill="${lvl.fill}" stroke="${lvl.stroke}" stroke-width="1"/>`;
  }).join("");

  const ariaLabel = `GitHub activity for ${USERNAME}. ${raw.totalContributions} contributions in the last year across ${activeDays} active days. Longest streak ${longestStreak} days. ${raw.publicRepos} public repositories. Top languages: ${topLangs.map((l) => `${l.name} ${l.pct}%`).join(", ")}.`;

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 596" width="1280" height="596" role="img" aria-label="${esc(ariaLabel)}">` +
    `<title>${esc(ariaLabel)}</title>` +
    `<style>` +
    `@font-face{font-family:"Bricolage Grotesque";font-weight:200 800;src:url(data:font/woff2;base64,${bricolageB64}) format("woff2")}` +
    `@font-face{font-family:"JetBrains Mono";font-weight:100 800;src:url(data:font/woff2;base64,${jbmonoB64}) format("woff2")}` +
    `.pac-top,.pac-bot{transform-origin:0 0}` +
    `.live-ring{transform-box:fill-box;transform-origin:center}` +
    `@media (prefers-reduced-motion: no-preference){` +
    `.pacman-wrap{animation:pac-move ${DURATION}s linear -${PHASE.toFixed(2)}s infinite}` +
    `.pac-top{animation:chomp-top .32s ease-in-out infinite}` +
    `.pac-bot{animation:chomp-bot .32s ease-in-out infinite}` +
    `.ghost{animation:ghost-move ${DURATION}s linear infinite}` +
    `.c-eat{animation:cell-eat ${DURATION}s linear infinite}` +
    `.c-hi,.c-peak{animation:cell-breathe 3.6s ease-in-out infinite}` +
    `.live-ring{animation:live-pulse 2.6s ease-out infinite}` +
    `.rise{animation:rise .8s cubic-bezier(.2,.7,.2,1) both}` +
    `.grow{animation:grow 1.1s .9s cubic-bezier(.2,.7,.2,1) both}` +
    `.col-in{animation:col-in .5s ease-out both}` +
    `}` +
    `.grow{transform-origin:784px 0}` +
    `@keyframes rise{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:none}}` +
    `@keyframes grow{from{transform:scaleX(0)}to{transform:none}}` +
    `@keyframes col-in{from{opacity:0}to{opacity:1}}` +
    `@media (prefers-reduced-motion: reduce){.arcade-layer,.live-ring{display:none}}` +
    `${pacKeyframes}` +
    `${ghostKeyframes}` +
    `@keyframes chomp-top{0%,100%{transform:rotate(-34deg)}50%{transform:rotate(-2deg)}}` +
    `@keyframes chomp-bot{0%,100%{transform:rotate(34deg)}50%{transform:rotate(2deg)}}` +
    `@keyframes cell-eat{0%{opacity:1}1.5%,52%{opacity:.14}62%,100%{opacity:1}}` +
    `@keyframes cell-breathe{0%,100%{opacity:1}50%{opacity:.68}}` +
    `@keyframes live-pulse{0%{transform:scale(1);opacity:.75}70%,100%{transform:scale(2.4);opacity:0}}` +
    `</style>` +
    `<defs>` +
    `<clipPath id="c"><rect width="1280" height="596" rx="28"/></clipPath>` +
    `<clipPath id="langbar"><rect x="784" y="264" width="408" height="12" rx="6"/></clipPath>` +
    `<clipPath id="heatmap-clip"><rect x="64" y="358" width="1152" height="208" rx="18"/></clipPath>` +
    `</defs>` +
    `<g clip-path="url(#c)">` +
    `<rect width="1280" height="596" fill="#131d19"/>` +
    `<path d="M-40 165 C 240 102 430 215 650 182 C 870 149 1030 105 1320 138" fill="none" stroke="#34c797" stroke-width="2" opacity="0.45"/>` +
    `<text x="64.0" y="82.0" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-weight="400" font-size="14" letter-spacing="0.06em" fill="#b8c0b8"><tspan fill="#ff9ec4">//</tspan> GITHUB ACTIVITY</text>` +
    `<circle class="live-ring" cx="${statusDotCx}" cy="77.5" r="5" fill="none" stroke="#34c797" stroke-width="1.5"/>` +
    `<circle cx="${statusDotCx}" cy="77.5" r="5" fill="#34c797"/>` +
    `<text x="1216.0" y="82.0" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-weight="400" font-size="12" letter-spacing="0.08em" fill="#b59f79" text-anchor="end">${esc(statusText)}</text>` +
    `<text x="64.0" y="162.0" font-family='"Bricolage Grotesque", "Helvetica Neue", Arial, sans-serif' font-weight="800" font-size="68" letter-spacing="-0.04em" fill="#faf5ec">GitHub activity.</text>` +
    `<path d="M284 176 Q 340 184 396 175 T 508 176" fill="none" stroke="#ff9ec4" stroke-width="4" stroke-linecap="round"/>` +
    `<line x1="64.0" y1="198" x2="1216.0" y2="198" stroke="#2c3d35" stroke-width="1.5"/>` +
    // Stat Card 1
    `<g class="rise" style="animation-delay:.2s">` +
    `<rect x="64" y="218" width="216" height="124" rx="18" fill="#192620" stroke="#2c3d35" stroke-width="1.5"/>` +
    `<text x="88" y="246" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-size="11" letter-spacing="0.08em" fill="#b59f79">CONTRIBUTIONS · 1Y</text>` +
    `<text x="88" y="296" font-family='"Bricolage Grotesque", "Helvetica Neue", Arial, sans-serif' font-weight="800" font-size="44" letter-spacing="-0.03em" fill="#faf5ec">${raw.totalContributions}</text>` +
    `<circle cx="92.5" cy="319.5" r="4" fill="#34c797"/>` +
    `<text x="104" y="324" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-size="12" fill="#b8c0b8">${activeDays} active days</text>` +
    `</g>` +
    // Stat Card 2
    `<g class="rise" style="animation-delay:.32s">` +
    `<rect x="296" y="218" width="216" height="124" rx="18" fill="#192620" stroke="#2c3d35" stroke-width="1.5"/>` +
    `<text x="320" y="246" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-size="11" letter-spacing="0.08em" fill="#b59f79">${streakLabel}</text>` +
    `<text x="320" y="296" font-family='"Bricolage Grotesque", "Helvetica Neue", Arial, sans-serif' font-weight="800" font-size="44" letter-spacing="-0.03em" fill="#faf5ec">${esc(streakBig)}</text>` +
    `<circle cx="324.5" cy="319.5" r="4" fill="#ff9ec4"/>` +
    `<text x="336" y="324" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-size="12" fill="#b8c0b8">${esc(streakSub)}</text>` +
    `</g>` +
    // Stat Card 3
    `<g class="rise" style="animation-delay:.44s">` +
    `<rect x="528" y="218" width="216" height="124" rx="18" fill="#192620" stroke="#2c3d35" stroke-width="1.5"/>` +
    `<text x="552" y="246" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-size="11" letter-spacing="0.08em" fill="#b59f79">PUBLIC REPOS</text>` +
    `<text x="552" y="296" font-family='"Bricolage Grotesque", "Helvetica Neue", Arial, sans-serif' font-weight="800" font-size="44" letter-spacing="-0.03em" fill="#faf5ec">${raw.publicRepos}</text>` +
    `<circle cx="556.5" cy="319.5" r="4" fill="#b59f79"/>` +
    `<text x="568" y="324" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-size="12" fill="#b8c0b8">${esc(reposSub)}</text>` +
    `</g>` +
    // Top Languages Card
    `<g class="rise" style="animation-delay:.56s">` +
    `<rect x="760" y="218" width="456" height="124" rx="18" fill="#192620" stroke="#2c3d35" stroke-width="1.5"/>` +
    `<text x="784" y="246" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-size="11" letter-spacing="0.08em" fill="#b59f79">TOP LANGUAGES</text>` +
    `<text x="1192" y="246" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-size="11" letter-spacing="0.08em" fill="#7d8c83" text-anchor="end">BY CODEBASE</text>` +
    `<g clip-path="url(#langbar)"><g class="grow">${langBarRects}</g></g>` +
    `${langLegend}` +
    `</g>` +
    // Heatmap Card
    `<rect x="64" y="358" width="1152" height="208" rx="18" fill="#192620" stroke="#2c3d35" stroke-width="1.5"/>` +
    `<text x="88" y="385" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-size="11" letter-spacing="0.08em" fill="#b59f79">CONTRIBUTION GRAPH · LAST 52 WEEKS</text>` +
    `<text x="1072" y="385" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-size="11" fill="#7d8c83" text-anchor="end">Less</text>` +
    `${heatmapLegendSquares}` +
    `<text x="1192" y="385" font-family='"JetBrains Mono", ui-monospace, Menlo, monospace' font-size="11" fill="#7d8c83" text-anchor="end">More</text>` +
    `${monthLabelsSvg}` +
    `${cellsSvg}` +
    `<g class="arcade-layer" clip-path="url(#heatmap-clip)">` +
    `${buildGhost("ghost", "#34c797", "-1.52")}` +
    `${buildGhost("ghost", "#ff9ec4", "-1.86")}` +
    `<g class="pacman-wrap">` +
    `<circle r="12" fill="#FFD43B" opacity="0.16"/>` +
    `<g class="pac-bot"><path d="M0 0 L9.5 0 A9.5 9.5 0 1 1 -9.5 0 Z" fill="#FFD43B"/></g>` +
    `<g class="pac-top"><path d="M0 0 L9.5 0 A9.5 9.5 0 1 0 -9.5 0 Z" fill="#FFD43B"/><circle cx="1.2" cy="-4.6" r="1.4" fill="#131d19"/></g>` +
    `</g>` +
    `</g>` +
    `</g>` +
    `</svg>`;

  fs.writeFileSync(OUTPUT_PATH, svg, "utf8");
  console.log(
    JSON.stringify(
      {
        output: OUTPUT_PATH,
        bytes: Buffer.byteLength(svg, "utf8"),
        totalContributions: raw.totalContributions,
        activeDays,
        currentStreak,
        longestStreak,
        publicRepos: raw.publicRepos,
        totalStars: raw.totalStars,
        weeks: weeks.length,
        topLangs: topLangs.map((l) => `${l.name}:${l.pct}%`),
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
