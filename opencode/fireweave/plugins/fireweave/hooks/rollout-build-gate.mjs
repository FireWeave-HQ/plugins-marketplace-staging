#!/usr/bin/env node
/**
 * Rollout-ready build gate — manifest ⇄ anchor under the scan scope this repo
 * declares. Shipped in the installed plugin at `hooks/rollout-build-gate.mjs`;
 * `/fireweave:initialise` copies it to `.fireweave/hooks/rollout-build-gate.mjs`
 * in the customer repo.
 *
 * ## The one behaviour to read before changing anything (ADR-019, D-C)
 *
 * This gate used to answer "no manifests found" with `pass: true`. That was
 * correct for exactly as long as manifests lived in git: an empty
 * `.fireweave/rollout-ready/` really did mean nobody had authored one. Manifests
 * live on fw-server now, so an empty answer stopped being evidence of anything —
 * and a fresh clone has no manifest files at all, by construction. Left as it
 * was, every repo would look exactly like a clean one, be permanently un-gated,
 * and nothing would say so.
 *
 * So absence is never green:
 *
 * | State                                   | Source | Verdict |
 * |---|---|---|
 * | No `.fireweave/project.json` at all     | — | **pass** — not a FireWeave repo; failing here would break every unrelated build. |
 * | `project.json` unreadable / not JSON    | — | **block** — an initialised repo whose pointer cannot be read is not a repo this gate can clear. |
 * | **No usable** `.cache/`                 | none | **block, `fw sync`.** An empty answer here means *this gate cannot see the contract*, not *there is no contract*. |
 * | `.cache/` this gate's `schemaVersion` cannot read | none | **block as `gate-outdated`, NOT `cache-required`** — the cache is newer than this copy of the gate, so fetching again cannot help. See {@link FIX}. |
 * | **Stale** cache (branch ≠ HEAD)         | `.cache/rollout-ready/` | **scan, with a warning** naming both branches and `fetchedAt`. A stale answer beats no answer — never a silent one. |
 * | **Fresh** cache                         | `.cache/rollout-ready/` | **scan normally**, fully offline. |
 * | Cache + non-empty outbox                | cache **∪** queue | **scan the union**, with every queued contribution TAGGED. The queue is the author's newest intent; excluding it would fail an author's own gate on their own offline work. |
 *
 * ## There is one manifest source (ADR-019 Phase 6)
 *
 * There used to be two, chosen by a `serverOwnedEvidence` discriminant: a repo
 * that had not migrated read `.fireweave/rollout-ready/` directly, and only a
 * server-owned one required the projection. Phase 6 removed the tracked leg
 * everywhere, so the discriminant had nothing left to discriminate — every repo
 * takes the projection path, and a repo without one is blocked rather than
 * silently scanned against a store that is no longer read.
 *
 * That is a REAL cost and it is deliberate: a repo that has never run `fw sync`
 * cannot build until it does. The block names `fw sync` as its fix, which is
 * reachable for every repo the gate now applies to — unlike the old
 * `cache-required` block, which used to fire on bound-only repos where `fw sync`
 * could not project what had never been put on a server.
 *
 * **Field presence, never the version number** (catalog PROJ-3) remains the rule
 * wherever shape is still read. `ProjectBindingSchema` accepts `version: 1 | 2`
 * only; server-owned never means `version: 3`.
 *
 * A cache whose checksums do not match, or whose `schemaVersion` this build does
 * not speak, is **absent, not data**: it falls through to the block row. Never
 * treat a corrupt projection as an empty one.
 *
 * ## Offline and dependency-free, by construction
 *
 * This file is committed into customer repos and run by a stop hook on every
 * agent turn. It imports node builtins only — no package import, no network
 * call, no `git` subprocess. The cache and queue layouts it reads are contracts
 * (`@fireweaveai/contracts/rollout/repo-state-cache.zod.ts` and
 * `manifest-queue.ts`); the minimum needed to decide "may I trust this?" is
 * re-implemented here rather than imported, and the constants below are marked
 * as the mirrors they are. `node:crypto` is the one addition to the import set:
 * a checksum is what separates a projection from a hand-edited file, and there
 * is no way to compute one without a hash primitive.
 *
 * ## The project's sync mode (feature coordination P3)
 *
 * The mode `fw sync` last recorded (`<git common dir>/fireweave/sync-settings.json`,
 * else the cache's `meta.json`; the strictest of the bound projects; never seen
 * means `outbox`) decides what this gate reads. `outbox`: the cache ∪ the
 * outbox, as above. `cache`: the cache alone — nothing is queued in that mode.
 * `live`: nothing local is trusted, and this copy cannot connect, so it passes
 * with a `not-verified` warning; `fw gate` (used whenever `fw` is installed)
 * reads fw-server instead. `fw gate` also revalidates the cache against the
 * server in the other two modes; this copy never does.
 */
import { readdir, readFile } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, extname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '../..');
const projPath = join(root, '.fireweave', 'project.json');
// There is deliberately no `.fireweave/rollout-ready/` path here. Phase 6 gave
// this gate ONE manifest source — the projection (cache ∪ queue) — for every
// repo, whatever shape its pointer is. The dead const that used to sit here was
// the last thing suggesting otherwise, and the skill's own spec table had copied
// that suggestion into an instruction.
const cacheDir = join(root, '.fireweave', '.cache');
const queueDir = join(
  gitCommonDir(root) ?? join(root, '.git'),
  'fireweave',
  'outbox'
);
/** `SYNC_SETTINGS_RELATIVE_PATH` under the git common dir, like the outbox. */
const syncSettingsPath = join(
  gitCommonDir(root) ?? join(root, '.git'),
  'fireweave',
  'sync-settings.json'
);

/**
 * The git common dir, read from disk: the manifest outbox lives under it, one
 * per clone, shared by its worktrees. MIRRORS `resolveGitCommonDir` in
 * rollout-tools (`tools/_git-common-dir.ts`); `rollout-build-gate.test.ts`
 * holds the two to the same answers. Walks up from `start` to the nearest
 * `.git`, as git does; `null` when none can be followed.
 */
function gitCommonDir(start) {
  let worktreeRoot = resolve(start);
  let dotGit = join(worktreeRoot, '.git');
  while (!existsSync(dotGit)) {
    const up = dirname(worktreeRoot);
    if (up === worktreeRoot) return null;
    worktreeRoot = up;
    dotGit = join(worktreeRoot, '.git');
  }
  let gitDir = dotGit;
  try {
    if (!statSync(dotGit).isDirectory()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
      if (!m) return null;
      gitDir = resolve(worktreeRoot, m[1]);
    }
  } catch {
    return null;
  }
  try {
    const common = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
    if (common) return resolve(gitDir, common);
  } catch {
    /* no commondir: the gitdir is the common dir */
  }
  return gitDir;
}

// ── Mirrors of the contracts, not second sources of truth ────────────────────
/**
 * `REPO_STATE_CACHE_SCHEMA_VERSION`. A different version reads as ABSENT.
 *
 * MIRRORED, not imported — this file ships standalone into customer repos and
 * cannot resolve `@fireweaveai/contracts`. `rollout-build-gate.test.ts` pins the
 * two together, which is the only thing stopping this from silently rejecting
 * every projection the current CLI writes.
 */
const CACHE_SCHEMA_VERSION = 2;
/** `MANIFEST_QUEUE_SCHEMA_VERSION`. A different version is UNREPLAYABLE, never skipped. */
const QUEUE_SCHEMA_VERSION = 1;
/**
 * `REPO_STATE_SERVER_OWNED`. The ONE `project.json.repoState` value that asserts
 * server-owned rollout state; any other value is an unrecognised claim, which is
 * not a claim. The repo-state migration writes it, this gate reads it.
 */
const REPO_STATE_SERVER_OWNED = 'server';
const CACHE_META_FILENAME = 'meta.json';
const CACHE_REPO_STATE_FILENAME = 'repo-state.json';
const CACHE_README_FILENAME = 'README.md';
const CACHE_ROLLOUT_READY_DIRNAME = 'rollout-ready';
const CACHE_CHANGELOG_DIRNAME = 'changelog';
/** `<ULID>.json` and nothing else — a README or an editor swapfile is not an entry. */
const QUEUE_ENTRY_FILENAME_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}\.json$/;
/**
 * Cached rows whose flags no longer demand an anchor. `archived` replaces the
 * old `rollout-ready/_archive/` directory (which the tracked scan never read,
 * because a directory name does not end in `.json`); `retiring` is a
 * branch-scoped tombstone whose dead code cleanup already removed.
 */
const RETIRED_MANIFEST_STATUS = new Set(['archived', 'retiring']);
/**
 * Cloud API host → web app origin, for the link a `manifest-conflicted`
 * warning carries. MIRRORS fw-cli's `login.ts` constants; any other server
 * gets the origin-free path, because a self-hosted server's web app may be on
 * any origin.
 */
const CLOUD_WEBAPP_BY_SERVER = new Map([
  ['https://app-server.fireweave.ai', 'https://app.fireweave.ai'],
  [
    'https://staging-app-server.fireweave.ai',
    'https://staging-app.fireweave.ai',
  ],
]);
/**
 * Remediation is per-STATE, not per-rule.
 *
 * `fw sync` used to be the answer to every cache finding, and for most of them
 * it is the right one: an absent, half-written or hand-edited projection is
 * rewritten wholesale by the next sync. For two states it is provably not, and
 * in both the advice sent the reader around a loop that cannot close.
 *
 *   * **A gate older than the CLI.** `CACHE_SCHEMA_VERSION` below is a hard
 *     mirror of the contracts constant, and this file is COPIED into the repo
 *     by `/fireweave:initialise` and never refreshed afterwards. Once the
 *     constant moves, every sync rewrites the cache at exactly the version this
 *     copy rejects — so "run `fw sync`" is an instruction to repeat the thing
 *     that just failed. The fix is to replace this file.
 *   * **An unreplayable queue entry.** Syncing cannot drain it (it is precisely
 *     what makes the drain report unfinished work), and until `fw doctor
 *     --repair` existed the only remaining exit was `rm` — which every message
 *     in the system, including the old wording here, told the reader not to
 *     take. Naming a real, non-destructive command is the difference between a
 *     warning and a way out.
 *
 * These strings reach CI, Cursor, and every other host where the gate runs and
 * `fw doctor` never does. For a lot of readers they are the only guidance there
 * is, which is why a wrong one is worth treating as a defect rather than as
 * wording.
 */
const FIX = {
  /** Nothing has ever been fetched here. */
  sync: 'run `fw sync` — a projection is how this gate sees server-owned manifests offline',
  /**
   * Something IS here and cannot be trusted. Worth saying that sync replaces
   * rather than merges: a reader looking at a corrupt file usually wants to
   * know whether they have to clean up first (they do not).
   */
  syncRewrite:
    'run `fw sync` — it rewrites the whole projection, so a partially written ' +
    'or hand-edited one is replaced rather than merged. Nothing needs deleting first.',
  // `/fireweave:adopt` replaces an older copy of this file and its wrapper
  // (0049 Stage D): the repair needs no re-initialise.
  gateOutdated:
    'this gate file is older than the CLI that wrote your cache, so `fw sync` ' +
    'cannot clear it — every sync rewrites the cache at the version this gate ' +
    'rejects. Update the Fireweave plugin, then run `/fireweave:adopt`: it ' +
    'replaces an older .fireweave/hooks/rollout-build-gate.mjs and .sh with the ' +
    "plugin's copies.",
  queueUnreplayable:
    'run `fw doctor --repair` — it renames the entry out of the queue instead ' +
    'of deleting it, so the edit stays on disk and `fw sync` can finish. Do ' +
    'not remove it by hand: a queued edit is the only copy of that work.',
  pointerUnreadable:
    'restore .fireweave/project.json from git, or re-bind the repo with `fw init`',
};

/** Which `fw sync` sentence — or none at all — a cache verdict earns. */
function cacheFixFor(code) {
  if (code === 'schema-version') return FIX.gateOutdated;
  if (code === 'never-synced') return FIX.sync;
  return FIX.syncRewrite;
}

/** Kept for the findings whose remediation genuinely is a plain fetch. */
const SYNC_FIX = FIX.sync;

const GENERIC_SCAN_EXCLUDE = [
  'node_modules',
  'dist',
  'build',
  'coverage',
  'vendor',
  '**/*.test.ts',
  '**/*.spec.ts',
  '**/__tests__/**',
];
/**
 * Scan vocabulary, keyed on SURFACE TYPE — mirror of
 * `@fireweaveai/contracts/rollout/surface-scan-vocabulary.ts` (FIR-322), pinned
 * by a regex over that source in `rollout-build-gate.test.ts`.
 *
 * This used to be a flat `SOURCE_EXTS` set with no `.svelte`, so the two
 * SvelteKit surfaces in FireWeave's own repo were never walked — and a missing
 * extension yields NO finding, which reads identically to a clean repo. The
 * flat list was the bug: every surface language re-opened the same silent hole.
 * `reconcile(build)` reported an orphan flag on a `.svelte` file while this gate
 * answered `{"pass":true,"findings":[]}` on the same tree.
 *
 * `anchorSyntaxes` declares what a valid anchor LOOKS like per language; it
 * deliberately does NOT narrow `ANCHOR_RE`, which stays comment-leader agnostic
 * (a matcher restricted to `//` would report success on a `.py` file it could
 * not read — worse than not scanning it, because the surface looks covered).
 */
const SURFACE_SCAN_VOCABULARY = {
  'ts-server': {
    extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
    anchorSyntaxes: ['slash'],
  },
  web: {
    extensions: [
      '.ts',
      '.tsx',
      '.js',
      '.jsx',
      '.mjs',
      '.cjs',
      '.svelte',
      '.vue',
      '.html',
    ],
    anchorSyntaxes: ['slash', 'html'],
  },
  go: { extensions: ['.go'], anchorSyntaxes: ['slash'] },
  rust: { extensions: ['.rs'], anchorSyntaxes: ['slash'] },
  python: { extensions: ['.py', '.pyi'], anchorSyntaxes: ['hash'] },
  dart: { extensions: ['.dart'], anchorSyntaxes: ['slash'] },
  java: { extensions: ['.java'], anchorSyntaxes: ['slash'] },
  swift: { extensions: ['.swift'], anchorSyntaxes: ['slash'] },
};
const SCAN_SURFACES = Object.keys(SURFACE_SCAN_VOCABULARY);
/** Extensions with no surface type yet — they ride along with every scan. */
const UNGOVERNED_SCAN_EXTENSIONS = ['.rb', '.kt', '.kts', '.php', '.cs'];
/**
 * What the ORPHAN scan opens — every extension any surface can contribute, plus
 * the ungoverned bridge. Constant, and mirrored from `ALL_SCAN_EXTENSIONS`.
 */
const ALL_SCAN_EXTENSIONS = new Set([
  ...SCAN_SURFACES.flatMap((s) => SURFACE_SCAN_VOCABULARY[s].extensions),
  ...UNGOVERNED_SCAN_EXTENSIONS,
]);
// Both markers. This file is a STANDALONE copy that runs inside the customer's
// repo with no imports, so the alternation is spelled here rather than shared —
// and it must accept `@fireweave-flag` forever, because every anchor written
// before the control-points rename uses it and they live in customer source.
const ANCHOR_RE =
  /@fireweave-(?:controlpoint|flag)\s+([A-Za-z0-9][A-Za-z0-9._-]*)/g;

/**
 * The union of the surfaces a repo actually declares — with the SAME three
 * cases as the contract: declared-and-known ⇒ exactly those; declared nothing
 * ⇒ every surface; declared something unknown ⇒ every surface AND the unknown
 * named, so the caller can block on it.
 *
 * Those three cases shape `extensions` / `surfaces` — which are DESCRIPTIVE.
 * `anchorScanExtensions` is CONSTANT and is what `collectAnchorFlags` walks:
 * the declared set is read out of the manifests this repo has already authored,
 * and the orphan check exists to find an anchor with no manifest, so scoping it
 * by that set makes the first anchor on a not-yet-manifested surface invisible
 * by construction. Widening can only ADD findings; narrowing on missing
 * information is the failure this whole file exists to remove — and a repo that
 * has declared SOME surfaces is still missing information about the rest.
 */
function resolveScanVocabulary(declaredSurfaces) {
  const known = [];
  const unknown = [];
  for (const s of declaredSurfaces) {
    if (Object.prototype.hasOwnProperty.call(SURFACE_SCAN_VOCABULARY, s)) {
      if (!known.includes(s)) known.push(s);
    } else if (!unknown.includes(s)) {
      unknown.push(s);
    }
  }
  const widened = unknown.length > 0 || known.length === 0;
  const surfaces = widened ? [...SCAN_SURFACES] : known;
  const extensions = new Set(UNGOVERNED_SCAN_EXTENSIONS);
  for (const s of surfaces) {
    for (const ext of SURFACE_SCAN_VOCABULARY[s].extensions)
      extensions.add(ext);
  }
  return {
    extensions,
    // Not `surfaces`. Not `declaredSurfaces`. Constant, on purpose.
    anchorScanExtensions: ALL_SCAN_EXTENSIONS,
    surfaces: [...surfaces].sort(),
    unknownSurfaces: unknown.sort(),
    widened,
  };
}

/**
 * A manifest's declared control points: `controlPoints` in schema 3, `flags`
 * in schemas 1–2 (Q342). Mirrors contracts' `manifestControlPoints` — this
 * hook is standalone JS and imports nothing. Returns `fallback` when the
 * manifest declares neither.
 */
function manifestControlPoints(manifest, fallback = []) {
  if (Array.isArray(manifest?.controlPoints)) return manifest.controlPoints;
  if (Array.isArray(manifest?.flags)) return manifest.flags;
  return fallback;
}

/**
 * Every `harness.surface` a manifest names — schema 1 carries one at the top
 * level, schema 2 one per `surfaces[]` entry. Both are read: a v2 manifest read
 * as v1 would declare no surface at all and quietly widen the scan.
 */
function collectManifestSurfaces(manifest, into) {
  const add = (v) => {
    if (typeof v === 'string' && v.length > 0) into.add(v);
  };
  add(manifest?.harness?.surface);
  for (const entry of Array.isArray(manifest?.surfaces)
    ? manifest.surfaces
    : []) {
    add(entry?.harness?.surface);
  }
}

/**
 * Where a PACKAGE surface (the SDK start profile, fireweave-sdk ADR-0012) keeps
 * its local values: the conventional control-points file, the call in it, and
 * one key's entry in that language's spelling. MIRRORS `PACKAGE_CONTROL_POINTS`
 * in `packages/rollout-tools/src/tools/_verify-eval-site-safe-defaults.ts` — this
 * hook imports nothing; `rollout-build-gate.test.ts` pins the two together.
 */
const PACKAGE_CONTROL_POINTS = {
  'ts-server': {
    file: 'src/fireweave/control-points.ts',
    define: 'defineControlPoints({ … })',
    entry: (k) => `'${k}': { local: true }`,
  },
  web: {
    file: 'src/fireweave/control-points.ts',
    define: 'defineControlPoints({ … })',
    entry: (k) => `'${k}': { local: true }`,
  },
  python: {
    file: 'fireweave_setup/control_points.py',
    define: 'define_control_points({ … })',
    entry: (k) => `"${k}": {"local": True}`,
  },
  go: {
    file: 'internal/fireweave/control_points.go',
    define: 'fw.DefineControlPoints(fw.LocalControlPoints{ … })',
    entry: (k) => `"${k}": {Local: true}`,
  },
  java: {
    file: 'FireweaveControlPoints.java',
    define: 'Fw.defineControlPoints(Map.of(…))',
    entry: (k) => `"${k}", LocalControlPoint.local(true)`,
  },
  rust: {
    file: 'src/fireweave_control_points.rs',
    define: 'define_control_points([…])',
    entry: (k) => `("${k}", LocalControlPoint::local(true))`,
  },
  dart: {
    file: 'lib/fireweave/control_points.dart',
    define: 'defineControlPoints({ … })',
    entry: (k) => `'${k}': LocalControlPoint.local(true)`,
  },
  swift: {
    file: 'FireweaveLocalControlPoints.swift',
    define: 'defineControlPoints([ … ])',
    entry: (k) => `"${k}": .local(true)`,
  },
};

/**
 * "Local ON" for `key` on the manifest's PACKAGE surfaces, or `null` when it
 * has none (the caller keeps its scaffold text). A surface is a package
 * surface when its `harness.kind` says so, or when the `project.json`
 * `surfaces[]` entry with the same `path` carries `harnessKind: 'package'` —
 * the match `verify_prod_path` makes. A scaffold surface beside them keeps the
 * `makeDevProvider()` clause.
 */
/**
 * The repo path of a TypeScript surface's control-points file when setup moved
 * its start file (startDir): `project.json` records `startPath` only then, and
 * the control-points file sits beside it. A package manifest's `harness.path`
 * names the app's entrypoint, so the app is the deepest recorded surface of the
 * same kind whose folder holds it. null keeps the conventional file.
 */
function movedControlPointsFile(harness, declared) {
  const holds = (e) =>
    e?.surface === harness.surface &&
    typeof e.path === 'string' &&
    (e.path === '.' ||
      harness.path === e.path ||
      harness.path.startsWith(`${e.path}/`));
  const d = declared
    .filter(holds)
    .sort((a, b) => b.path.length - a.path.length)[0];
  const start = d?.startPath;
  if (typeof start !== 'string' || typeof d.path !== 'string') return null;
  const inside = d.path === '.' || start.startsWith(`${d.path}/`);
  const m = /^(.*\/)?start(\.server)?\.ts$/.exec(start);
  return inside && m ? `${m[1] ?? ''}control-points${m[2] ?? ''}.ts` : null;
}

function packageLocalOn(key, manifest, projectRaw) {
  const harnesses = [
    manifest?.harness,
    ...(Array.isArray(manifest?.surfaces)
      ? manifest.surfaces.map((e) => e?.harness)
      : []),
  ].filter((h) => h && typeof h.surface === 'string');
  const declared = Array.isArray(projectRaw?.surfaces)
    ? projectRaw.surfaces
    : [];
  const isPackage = (h) =>
    h.kind === 'package' ||
    declared.some((d) => d?.path === h.path && d?.harnessKind === 'package');
  const pkg = harnesses.filter(
    (h) => isPackage(h) && PACKAGE_CONTROL_POINTS[h.surface]
  );
  if (pkg.length === 0) return null;
  const clauses = new Set(
    pkg.map((h) => {
      const sp = PACKAGE_CONTROL_POINTS[h.surface];
      const file = movedControlPointsFile(h, declared) ?? sp.file;
      return `add \`${sp.entry(key)}\` to \`${sp.define}\` in that surface's control-points file (\`${file}\`)`;
    })
  );
  const clause = [...clauses].join('; ');
  return pkg.length === harnesses.length
    ? clause
    : `${clause}; on a scaffold surface, that surface's makeDevProvider() devFlags: { '${key}': true }`;
}

function matchesGlob(path, pattern) {
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3);
    return path === prefix || path.startsWith(`${prefix}/`);
  }
  const re = new RegExp(
    `^${pattern
      .split('/')
      .map((part) => {
        if (part === '**') return '.*';
        return part
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '[^/]*');
      })
      .join('/')}$`
  );
  return re.test(path);
}

function isScanExcluded(relPath, excludeSegments, excludeGlobs) {
  if (excludeSegments.some((seg) => relPath.split('/').includes(seg)))
    return true;
  return excludeGlobs.some((g) => matchesGlob(relPath, g));
}

function isUnderSourceRoot(relPath, sourceRoots) {
  if (sourceRoots.length === 0) return true;
  return sourceRoots.some((r) => relPath === r || relPath.startsWith(`${r}/`));
}

function splitExcludes(patterns) {
  const segments = [];
  const globs = [];
  const segmentOnly = new Set([
    'node_modules',
    'dist',
    'build',
    'coverage',
    'vendor',
  ]);
  for (const p of patterns) {
    if (segmentOnly.has(p) || (!p.includes('*') && !p.includes('?')))
      segments.push(p);
    else globs.push(p);
  }
  return { segments, globs };
}

async function readTextOrNull(path) {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

function fileChecksum(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

/**
 * Scan scope, from the cached `repo_state` row and nowhere else.
 *
 * This function MIRRORS `resolveRolloutScanOptions` in
 * `@fireweaveai/rollout-engine`'s scanner rather than importing it — this file ships
 * standalone into a customer repo and cannot resolve `@fireweaveai/*`. The two
 * must therefore be changed together: if the gate and the SDK disagree about
 * which tree gets scanned, the gate is checking a different repo than the
 * scanner reports on.
 *
 * Both used to read `rolloutReady` out of the committed `.fireweave/project.json`
 * as well. They no longer do — scan scope is a `repo_state` field, and the
 * projection is where this worktree sees it. A repo with no projection falls
 * through to the generic excludes and an empty `sourceRoots`, i.e. scans the
 * WHOLE repo: too wide reports extra orphan anchors, which somebody sees; too
 * narrow reports nothing, which is indistinguishable from a clean repo.
 */
function scanConfigFrom(source) {
  const sourceRoots = Array.isArray(source?.sourceRoots)
    ? source.sourceRoots
    : [];
  const scanExclude = Array.isArray(source?.scanExclude)
    ? source.scanExclude
    : GENERIC_SCAN_EXCLUDE;
  const { segments, globs } = splitExcludes(scanExclude);
  return { sourceRoots, excludeSegments: segments, excludeGlobs: globs };
}

// ── The pointer ──────────────────────────────────────────────────────────────

/**
 * `absent` is a pass (row 1); every other non-`ok` outcome is a block. An
 * initialised repo whose pointer will not parse is precisely the state a
 * `catch {}` used to launder into a green build.
 */
async function readProject() {
  if (!existsSync(projPath)) return { status: 'absent' };
  const text = await readTextOrNull(projPath);
  if (text === null) return { status: 'unreadable', reason: 'cannot be read' };
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return {
      status: 'invalid',
      reason: `is not valid JSON (${String(err?.message ?? err)})`,
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'invalid', reason: 'is not a JSON object' };
  }
  return { status: 'ok', raw };
}

// ── Leg B: the projection (`.fireweave/.cache/`) ─────────────────────────────

async function readCacheFiles() {
  const out = new Map();
  for (const rel of [
    CACHE_META_FILENAME,
    CACHE_REPO_STATE_FILENAME,
    CACHE_README_FILENAME,
  ]) {
    const text = await readTextOrNull(join(cacheDir, rel));
    if (text !== null) out.set(rel, text);
  }
  for (const sub of [CACHE_ROLLOUT_READY_DIRNAME, CACHE_CHANGELOG_DIRNAME]) {
    let names;
    try {
      names = await readdir(join(cacheDir, sub));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue;
      const text = await readTextOrNull(join(cacheDir, sub, name));
      if (text !== null) out.set(`${sub}/${name}`, text);
    }
  }
  return out;
}

/**
 * The minimum of `validateRepoStateCache` this gate needs: schema version,
 * branch, and the checksum map in BOTH directions. An unlisted file matters as
 * much as a missing one — a stale manifest left behind by an earlier sync would
 * otherwise read as part of this branch's view, which is how an abandoned draft
 * greens a branch it was never on.
 */
function validateCache(files) {
  const metaText = files.get(CACHE_META_FILENAME);
  if (metaText === undefined) {
    return {
      status: 'absent',
      code: 'never-synced',
      reason: `no .fireweave/.cache/${CACHE_META_FILENAME}: this worktree has never been synced, or a sync did not reach its final step`,
    };
  }
  let meta;
  try {
    meta = JSON.parse(metaText);
  } catch {
    return {
      status: 'invalid',
      code: 'not-json',
      reason: `.fireweave/.cache/${CACHE_META_FILENAME} is not JSON`,
    };
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return {
      status: 'invalid',
      code: 'not-object',
      reason: `.fireweave/.cache/${CACHE_META_FILENAME} is not a JSON object`,
    };
  }
  if (meta.schemaVersion !== CACHE_SCHEMA_VERSION) {
    return {
      status: 'invalid',
      code: 'schema-version',
      reason: `cache schemaVersion ${JSON.stringify(meta.schemaVersion)} ≠ ${CACHE_SCHEMA_VERSION} — this gate reads a different layout, and guessing which half of an older one is still true costs more than re-fetching`,
    };
  }
  if (typeof meta.branch !== 'string' || meta.branch.length === 0) {
    return {
      status: 'invalid',
      code: 'no-branch',
      reason: `.fireweave/.cache/${CACHE_META_FILENAME} names no branch — the reader's view is branch-keyed and cannot be placed without one`,
    };
  }
  const checksums = meta.checksums;
  if (!checksums || typeof checksums !== 'object' || Array.isArray(checksums)) {
    return {
      status: 'invalid',
      code: 'no-checksums',
      reason: `.fireweave/.cache/${CACHE_META_FILENAME} carries no checksum map — integrity is what makes a partial write indistinguishable from no write`,
    };
  }
  const detail = [];
  for (const [rel, expected] of Object.entries(checksums)) {
    const text = files.get(rel);
    if (text === undefined) {
      detail.push(`${rel}: listed in meta.checksums but missing on disk`);
      continue;
    }
    if (fileChecksum(text) !== expected) {
      detail.push(
        `${rel}: checksum mismatch (hand-edited or partially written)`
      );
    }
  }
  for (const rel of files.keys()) {
    if (rel === CACHE_META_FILENAME) continue;
    if (!Object.prototype.hasOwnProperty.call(checksums, rel)) {
      detail.push(`${rel}: present on disk but not listed in meta.checksums`);
    }
  }
  if (detail.length > 0) {
    return {
      status: 'invalid',
      code: 'integrity',
      reason:
        'the cache does not match its own manifest — treating it as ABSENT rather than as data',
      detail: detail.sort(),
    };
  }
  return { status: 'ok', meta };
}

/** The cached `repo_state` row — where `sourceRoots` / `scanExclude` live post-migration. */
function repoStateFromCache(files) {
  const text = files.get(CACHE_REPO_STATE_FILENAME);
  if (text === undefined) return null;
  try {
    return JSON.parse(text)?.repoState ?? null;
  } catch {
    return null;
  }
}

/**
 * The `conflicted` drafts (P4) `fw sync` keeps in `meta.json`, as rows.
 * MIRRORS fw-cli's `conflictedRows` in `src/gate/rollout-gate.ts`.
 */
function conflictedRows(meta) {
  const byProject = meta?.conflicted;
  if (!byProject || typeof byProject !== 'object') return [];
  return Object.entries(byProject).flatMap(([projectId, list]) =>
    (Array.isArray(list) ? list : []).map((c) => ({
      feature: String(c?.feature),
      projectId,
      shadowed: false,
      status: 'conflicted',
      flags: (Array.isArray(c?.controlPointKeys) ? c.controlPointKeys : []).map(
        (key) => ({ key })
      ),
      manifest: null,
    }))
  );
}

/** One row per `.cache/rollout-ready/<feature>.json`. */
function cachedManifestRows(files, findings) {
  const rows = [];
  const prefix = `${CACHE_ROLLOUT_READY_DIRNAME}/`;
  for (const [rel, text] of files) {
    if (!rel.startsWith(prefix) || !rel.endsWith('.json')) continue;
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      findings.push({
        rule: 'manifest-invalid',
        severity: 'block',
        message: `cached manifest .fireweave/.cache/${rel} is invalid JSON`,
        fix: SYNC_FIX,
      });
      continue;
    }
    rows.push({
      feature: rel.slice(prefix.length, -'.json'.length),
      projectId: raw?.row?.projectId,
      shadowed: raw?._shadowed === true,
      status: raw?.row?.status,
      flags: manifestControlPoints(raw?.row?.manifest),
      manifest: raw?.row?.manifest ?? null,
    });
  }
  return rows;
}

// ── Leg C: the author's own unsynced outbox (`.git/fireweave/outbox/`) ───────

/**
 * Entries in REPLAY order (ascending ULID = ascending authoring time), plus
 * whatever could not be read. Unreadable entries are REPORTED, never skipped: a
 * skipped entry is a manifest edit that vanished.
 */
async function readQueue() {
  let names;
  try {
    names = await readdir(queueDir);
  } catch {
    return { entries: [], unreplayable: [] };
  }
  const entries = [];
  const unreplayable = [];
  for (const file of names
    .filter((n) => QUEUE_ENTRY_FILENAME_PATTERN.test(n))
    .sort()) {
    const text = await readTextOrNull(join(queueDir, file));
    if (text === null) {
      unreplayable.push({ file, reason: 'cannot be read' });
      continue;
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      unreplayable.push({ file, reason: 'not valid JSON' });
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      unreplayable.push({ file, reason: 'not a JSON object' });
      continue;
    }
    if (raw._schemaVersion !== QUEUE_SCHEMA_VERSION) {
      unreplayable.push({
        file,
        reason: `queue entry schema v${JSON.stringify(raw._schemaVersion)} — this gate speaks v${QUEUE_SCHEMA_VERSION}`,
      });
      continue;
    }
    if (
      raw.kind !== 'upsert-manifest' ||
      typeof raw.feature !== 'string' ||
      typeof raw.branch !== 'string' ||
      manifestControlPoints(raw.manifest, null) === null
    ) {
      unreplayable.push({ file, reason: 'not a replayable manifest upsert' });
      continue;
    }
    entries.push({
      id: typeof raw.id === 'string' ? raw.id : file.slice(0, -'.json'.length),
      feature: raw.feature,
      branch: raw.branch,
      queuedAt: typeof raw._queuedAt === 'string' ? raw._queuedAt : null,
      flags: manifestControlPoints(raw.manifest),
      manifest: raw.manifest,
    });
  }
  return { entries, unreplayable };
}

// ── The branch, without shelling out to git ──────────────────────────────────

/**
 * `null` on a detached HEAD or outside a checkout — a branch this gate cannot
 * name is a staleness check it does not make, never a staleness check it fails.
 */
async function currentBranch() {
  const dotGit = join(root, '.git');
  if (!existsSync(dotGit)) return null;
  let headPath = join(dotGit, 'HEAD');
  // A FILE at `.git` means a linked worktree or a submodule: it points elsewhere.
  const pointer = await readTextOrNull(dotGit);
  if (pointer !== null) {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
    if (!m) return null;
    const gitdir = m[1];
    headPath = join(isAbsolute(gitdir) ? gitdir : join(root, gitdir), 'HEAD');
  }
  const head = await readTextOrNull(headPath);
  if (head === null) return null;
  const ref = /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(head);
  return ref ? ref[1] : null;
}

// ── Anchors ──────────────────────────────────────────────────────────────────

function parseAnchors(text) {
  const keys = [];
  let m;
  ANCHOR_RE.lastIndex = 0;
  while ((m = ANCHOR_RE.exec(text)) !== null) keys.push(m[1]);
  return keys;
}

/**
 * A directory the anchor scan never reads (0049 Stage D): every file under it
 * would be dropped by the filters `collectAnchorFlags` applies anyway — an
 * excluded segment in its path, a `<prefix>/**` exclude covering it, or no
 * source root at, above or below it. The walk used to read `node_modules`
 * whole and filter afterwards (2.8–3.7 s on a 42,795-directory tree). Pruning
 * changes no verdict: the files kept, and their order, are the same. Mirrors
 * `fw gate` (`packages/fw-cli/src/gate/rollout-gate.ts`).
 */
function isPrunedDir(relDir, scan) {
  const segments = relDir.split('/');
  if (scan.excludeSegments.some((seg) => segments.includes(seg))) return true;
  for (const g of scan.excludeGlobs) {
    if (!g.endsWith('/**')) continue;
    const prefix = g.slice(0, -3);
    if (relDir === prefix || relDir.startsWith(`${prefix}/`)) return true;
  }
  if (scan.sourceRoots.length === 0) return false;
  return !scan.sourceRoots.some(
    (r) =>
      relDir === r || relDir.startsWith(`${r}/`) || r.startsWith(`${relDir}/`)
  );
}

async function walkSourceFiles(dir, relBase, out, extensions, scan) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (isPrunedDir(relPath, scan)) continue;
      await walkSourceFiles(
        join(dir, entry.name),
        relPath,
        out,
        extensions,
        scan
      );
    } else if (
      entry.isFile() &&
      extensions.has(extname(entry.name).toLowerCase())
    ) {
      out.push(relPath);
    }
  }
}

async function collectAnchorFlags(scan, vocabulary) {
  const files = [];
  // `anchorScanExtensions`, never `extensions` — see `resolveScanVocabulary`.
  await walkSourceFiles(root, '', files, vocabulary.anchorScanExtensions, scan);
  const byKey = new Map();
  for (const relPath of files) {
    if (!isUnderSourceRoot(relPath, scan.sourceRoots)) continue;
    if (isScanExcluded(relPath, scan.excludeSegments, scan.excludeGlobs))
      continue;
    const text = await readTextOrNull(join(root, relPath));
    if (text === null) continue;
    for (const key of parseAnchors(text)) {
      if (!byKey.has(key)) byKey.set(key, relPath);
    }
  }
  return byKey;
}

/**
 * The strictest recorded sync mode; never seen means `outbox`. MIRRORS
 * `readSyncMode` in rollout-tools (`tools/_sync-settings.ts`) and the order of
 * contracts' `SyncModeSchema`.
 */
async function syncMode() {
  const order = ['outbox', 'cache', 'live'];
  const read = async (path) => {
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch {
      return null;
    }
  };
  const settingsOf = (doc) =>
    doc?.projectSettings && typeof doc.projectSettings === 'object'
      ? doc.projectSettings
      : null;
  // A record no `fw sync` wrote yet (no projectIds) is merged over the cache's.
  const record = await read(syncSettingsPath);
  const settings = Array.isArray(record?.projectIds)
    ? (settingsOf(record) ?? {})
    : {
        ...settingsOf(await read(join(cacheDir, CACHE_META_FILENAME))),
        ...settingsOf(record),
      };
  let mode = 'outbox';
  for (const s of Object.values(settings)) {
    if (order.indexOf(s?.syncMode) > order.indexOf(mode)) mode = s.syncMode;
  }
  return mode;
}

// ── Verdict ──────────────────────────────────────────────────────────────────

/**
 * A `conflicted` draft (feature coordination P4): a merge met it with a stale
 * base whose control-point changes overlap the shipped contract's, so it did
 * not ship. Its control points count as known until a person resolves it in
 * the web app; the gate warns and never blocks on it. The link MIRRORS
 * `webappPaths.projectRepositories` (else `webappPaths.feature`) in
 * `@fireweaveai/contracts/webapp`.
 */
function conflictWarning(projectRaw, feature, row, keys) {
  const path =
    typeof projectRaw?.orgId === 'string' && typeof row.projectId === 'string'
      ? `/org/${encodeURIComponent(projectRaw.orgId)}/projects/${encodeURIComponent(row.projectId)}/settings/repositories`
      : `/features/${encodeURIComponent(feature)}` +
        (typeof row.projectId === 'string'
          ? `?project=${encodeURIComponent(row.projectId)}`
          : '');
  const server = projectRaw?.server?.url;
  const origin =
    typeof server === 'string'
      ? CLOUD_WEBAPP_BY_SERVER.get(server.replace(/\/+$/, ''))
      : undefined;
  return {
    rule: 'manifest-conflicted',
    severity: 'warn',
    message: `feature '${feature}' did not ship: its manifest was merged on a stale base and changes the same control point(s) as the shipped contract, so it waits for a person — its control points (${keys.join(', ') || 'none'}) count as known here until then`,
    fix: `resolve it in the web app ("Take this version" or "Keep shipped"): ${origin ? `${origin}${path}` : path}`,
  };
}

function emit(findings) {
  const pass = !findings.some((f) => f.severity === 'block');
  process.stdout.write(JSON.stringify({ pass, findings }) + '\n');
  process.exit(pass ? 0 : 1);
}

async function main() {
  const findings = [];
  const proj = await readProject();

  // ROW 1 — no pointer at all. Not a FireWeave repo; nothing to gate.
  if (proj.status === 'absent') return emit(findings);

  if (proj.status !== 'ok') {
    findings.push({
      rule: 'project-json-unreadable',
      severity: 'block',
      message: `.fireweave/project.json ${proj.reason} — an initialised repo whose pointer cannot be read is not a repo this gate can clear`,
      // Previously the one block that named no fix at all. The pointer is
      // committed, so `git checkout` is usually the shortest way back, and
      // `fw init` is the answer when it never existed rather than got mangled.
      fix: FIX.pointerUnreadable,
    });
    return emit(findings);
  }

  const mode = await syncMode();
  if (mode === 'live') {
    findings.push({
      rule: 'not-verified',
      severity: 'warn',
      message: `could not verify against fw-server (this gate does not connect to fw-server). This project's sync mode is live, so this gate reads no local cache and does not block.`,
      fix: 'connect and run the gate again: `fw gate` reads fw-server (run `fw login` if the profile is signed out)',
    });
    return emit(findings);
  }

  /** Scan scope. Set from the projection once the cache validates — see ROW 3. */
  let scan;
  /** flag key → `{ origin: 'cache' | 'queue', feature, entryId?, queuedAt? }`. */
  const manifestFlags = new Map();
  /** `harness.surface` values the repo's own manifests declare — the scan vocabulary's input. */
  const declaredSurfaces = new Set();
  /** Pushed only once the vocabulary is known, so the info line can name it. */
  let manifestSource = null;
  /** Control-point keys of `conflicted` drafts (P4): known, never demanded. */
  const conflictedKeys = new Set();
  const conflictWarnings = [];

  {
    const cacheFiles = await readCacheFiles();
    const cache = validateCache(cacheFiles);
    // Only `outbox` mode queues edits, so only it overlays them.
    const queue =
      mode === 'outbox' ? await readQueue() : { entries: [], unreplayable: [] };

    // Reported in EVERY pointer row, including the block below: an entry that
    // cannot be read is an authored manifest nobody can check.
    for (const u of queue.unreplayable) {
      findings.push({
        rule: 'queue-unreplayable',
        severity: 'block',
        unsynced: true,
        message: `.git/fireweave/outbox/${u.file} is an unsynced manifest edit this gate cannot read (${u.reason}) — a queued edit that cannot be read is a contract that cannot be checked, and skipping it silently is how an author's own work disappears`,
        fix: FIX.queueUnreplayable,
      });
    }

    // ROW 3 — server-owned, no usable projection. Never green on absent evidence.
    //
    // Two verdicts, because the reader has two different problems. Every code
    // except `schema-version` means the CACHE is unusable and the next fetch
    // replaces it. `schema-version` means THIS FILE is unusable — the cache is
    // probably fine and simply newer than the gate reading it — so it gets its
    // own rule, `gate-outdated`. A caller that acted on `cache-required` here
    // would keep re-fetching a projection that was never the problem.
    if (cache.status !== 'ok') {
      const gateOutdated = cache.code === 'schema-version';
      findings.push({
        rule: gateOutdated ? 'gate-outdated' : 'cache-required',
        severity: 'block',
        message: gateOutdated
          ? `this build gate cannot read .fireweave/.cache/: ${cache.reason}. The gate is copied into the repo by \`/fireweave:initialise\` and is never refreshed by \`fw sync\`, so a newer CLI writes a projection this copy will go on rejecting. Your cache is not necessarily wrong — this file is out of date.`
          : `manifests for this repo are server-owned and there is no usable .fireweave/.cache/: ${cache.reason}. An absent manifest set is NOT evidence that no manifest exists, so this gate refuses to pass on it.`,
        fix: cacheFixFor(cache.code),
        ...(cache.detail ? { detail: cache.detail } : {}),
      });
      // No anchor scan: without a manifest source every anchor would report as
      // an orphan, burying the one finding that is actually true.
      return emit(findings);
    }

    const branch = await currentBranch();

    // ROW 4 — stale. Manifests are branch-keyed, so a different branch is a
    // different ANSWER, not merely an older one. Scan anyway; say so loudly.
    if (branch !== null && branch !== cache.meta.branch) {
      findings.push({
        rule: 'cache-stale',
        severity: 'warn',
        message: `.fireweave/.cache/ was composed for branch '${cache.meta.branch}' (fetched ${cache.meta.fetchedAt ?? 'unknown'}) but HEAD is '${branch}' — manifests are branch-keyed, so this is a different answer, not an older one. Scanning against it anyway; do not read a green result as agreement.`,
        fix: SYNC_FIX,
      });
    }

    // ROWS 5 + 6 — scan the cache, unioned with the author's own queued edits.
    // The queue is matched on the branch the reader is actually on; with no
    // branch to read (detached HEAD, no checkout) the projection's own branch is
    // the only coherent reference.
    const referenceBranch = branch ?? cache.meta.branch;
    const latestQueuedByFeature = new Map();
    for (const e of queue.entries) {
      if (e.branch === referenceBranch) latestQueuedByFeature.set(e.feature, e);
    }

    scan = scanConfigFrom(repoStateFromCache(cacheFiles));
    const rows = [
      ...cachedManifestRows(cacheFiles, findings),
      ...conflictedRows(cache.meta),
    ];
    let usedRows = 0;
    for (const row of rows) {
      // A shipped row the branch's own draft shadows is not this branch's answer.
      if (row.shadowed) continue;
      if (row.status === 'conflicted') {
        const keys = row.flags
          .map((f) => f?.key)
          .filter((k) => typeof k === 'string');
        for (const k of keys) conflictedKeys.add(k);
        conflictWarnings.push(
          conflictWarning(proj.raw, row.feature, row, keys)
        );
        continue;
      }
      if (RETIRED_MANIFEST_STATUS.has(row.status)) continue;
      // The author's unsynced edit is newer than the projection it displaces.
      if (latestQueuedByFeature.has(row.feature)) continue;
      usedRows++;
      collectManifestSurfaces(row.manifest, declaredSurfaces);
      for (const f of row.flags) {
        if (f?.key)
          manifestFlags.set(f.key, {
            origin: 'cache',
            feature: row.feature,
            flag: f,
            manifest: row.manifest,
          });
      }
    }
    for (const e of latestQueuedByFeature.values()) {
      collectManifestSurfaces(e.manifest, declaredSurfaces);
      for (const f of e.flags) {
        if (f?.key) {
          manifestFlags.set(f.key, {
            origin: 'queue',
            feature: e.feature,
            entryId: e.id,
            queuedAt: e.queuedAt,
            flag: f,
            manifest: e.manifest,
          });
        }
      }
    }

    const queuedFeatures = [...latestQueuedByFeature.keys()].sort();
    manifestSource = {
      rule: 'manifest-source',
      severity: 'info',
      ...(queuedFeatures.length > 0 ? { unsynced: true } : {}),
      message:
        `manifest source: .fireweave/.cache/rollout-ready (${usedRows} row(s), branch '${cache.meta.branch}', fetched ${cache.meta.fetchedAt ?? 'unknown'})` +
        (queuedFeatures.length > 0
          ? ` ∪ the outbox (${latestQueuedByFeature.size} UNSYNCED edit(s): ${queuedFeatures.join(', ')}) — teammates cannot see queued entries until the queue drains`
          : ''),
    };
  }

  // The scan VOCABULARY (which files are even opened) is derived from the
  // surface types this repo's own manifests declare — never a flat list.
  const vocabulary = resolveScanVocabulary([...declaredSurfaces]);
  if (manifestSource !== null) {
    // Deferred to here so the one INFO line a pointer-shaped repo always emits
    // also says which surfaces were scanned. "Which files did you even open?"
    // is not separable from "what did you find".
    manifestSource.message +=
      ` — scan vocabulary: ${vocabulary.surfaces.join(', ')}` +
      (vocabulary.widened && declaredSurfaces.size === 0
        ? ' (no manifest declares a surface; widened to every known surface rather than scanning nothing)'
        : '') +
      ' — orphan scan opens every known extension regardless, since an anchor on a' +
      ' surface no manifest declares is exactly what it exists to find';
    findings.push(manifestSource);
  }
  if (vocabulary.unknownSurfaces.length > 0) {
    findings.push({
      rule: 'scan-vocabulary-unknown-surface',
      severity: 'block',
      message:
        `surface type(s) ${vocabulary.unknownSurfaces.map((s) => `'${s}'`).join(', ')} have no scan vocabulary in this gate — ` +
        `it cannot say which files that surface lives in, so it cannot say the surface is clean. ` +
        `Scanning the union of every KNOWN surface (${vocabulary.surfaces.join(', ')}) meanwhile; ` +
        `a surface nobody can scan contributing zero findings is exactly the silence this gate exists to remove.`,
      fix: 'this gate copy predates the surface type — re-copy .fireweave/hooks/rollout-build-gate.mjs from the installed plugin, or add the surface to SURFACE_SCAN_VOCABULARY in packages/contracts/src/rollout/surface-scan-vocabulary.ts and every mirror',
    });
  }

  findings.push(...conflictWarnings);

  const anchorMap = await collectAnchorFlags(scan, vocabulary);
  const anchorFlags = new Set(anchorMap.keys());

  for (const coded of anchorFlags) {
    if (!manifestFlags.has(coded) && !conflictedKeys.has(coded)) {
      findings.push({
        rule: 'orphan-anchor',
        severity: 'block',
        message: `coded control point '${coded}' has no manifest entry (orphan control point) — ${anchorMap.get(coded)}`,
        fix: `if you authored this manifest it is not in this worktree's view — ${SYNC_FIX}, which also sends the outbox`,
      });
    }
  }
  for (const [declared, origin] of manifestFlags) {
    if (!anchorFlags.has(declared)) {
      findings.push({
        rule: 'manifest-flag-no-anchor',
        severity: 'block',
        ...(origin.origin === 'queue' ? { unsynced: true } : {}),
        message:
          `manifest control point '${declared}' has no code anchor` +
          (origin.origin === 'queue'
            ? ` — declared by the UNSYNCED queued edit ${origin.entryId} ('${origin.feature}'), which teammates cannot see`
            : ''),
      });
    }
  }

  // RAMP-1 — the feature stays OFF until the ramp turns it on.
  //
  // This rule lives in `assert_dev_checklist` too, and it has to live here as
  // well: `assert_dev_checklist` is an MCP tool an agent chooses to call, while
  // this gate is what the Cursor and Claude stop hooks actually run on every
  // stop. A flag that ships `default: true` past a green stop hook is on at 100%
  // before ramp step 1, and nothing in the hook path had ever looked.
  //
  // Scope, stated so the gap is not mistaken for coverage: this checks the
  // DECLARED default only. The value actually served outside the ramp cohort is
  // the second argument at the evaluation site, and resolving that needs the TS
  // compiler API (`_verify-eval-site-safe-defaults.ts`) which this standalone
  // `.mjs` cannot import. `assert_dev_checklist` remains the only gate that
  // checks the eval site.
  for (const [declared, origin] of manifestFlags) {
    const flag = origin.flag;
    if (!flag) continue;
    // Non-false / non-null / non-string default ships the feature on before the
    // first ramp step (`default: 1` is as bad as `true`; string defaults are
    // multivariate variant keys and stay out). Mirrors assert_dev_checklist.
    const onByDefault =
      flag.default === true ||
      (typeof flag.default === 'number' && flag.default !== 0);
    if (!onByDefault) continue;
    // A recorded exception is only legal with `default === true` (the manifest
    // schema enforces it) and downgrades block → warn for an honest kill-switch.
    const ex = flag.default === true ? flag.ramp1Exception : undefined;
    // A package surface keeps local values in its control-points file; the
    // scaffold's `makeDevProvider()` devFlags do not exist there (T7).
    const localOn = packageLocalOn(declared, origin.manifest, proj.raw);
    findings.push(
      ex
        ? {
            rule: 'ramp1-default',
            severity: 'warn',
            ...(origin.origin === 'queue' ? { unsynced: true } : {}),
            message: `manifest control point '${declared}' ('${origin.feature}') has default true — recorded RAMP-1 exception (${ex.trackedBy}: ${ex.reason})`,
            fix:
              localOn === null
                ? `Remediate under ${ex.trackedBy} (owner ${ex.owner}): create the provider flag at 100% ON → verify serving → set eval-site + controlPoints[].default to false, move local ON to makeDevProvider() devFlags, remove ramp1Exception. Never flip code first.`
                : `Remediate under ${ex.trackedBy} (owner ${ex.owner}): serve the control point at 100% ON from its rollout → verify serving → set eval-site + controlPoints[].default to false, move local ON to the control-points file (${localOn}), remove ramp1Exception. Never flip code first.`,
          }
        : {
            rule: 'ramp1-default',
            severity: 'block',
            ...(origin.origin === 'queue' ? { unsynced: true } : {}),
            message: `manifest control point '${declared}' ('${origin.feature}') has default ${JSON.stringify(flag.default)} — RAMP-1 requires the feature to stay off until ramp`,
            fix:
              localOn === null
                ? `Set controlPoints[].default to false for '${declared}' via fw tool upsert-rollout-manifest. Local dogfood ON → that surface's makeDevProvider() devFlags: { '${declared}': true } — never fw.controlPoints.getBooleanValue(key, true). Prod ON is the ramp.`
                : `Set controlPoints[].default to false for '${declared}' via fw tool upsert-rollout-manifest. Local dogfood ON → ${localOn} — never a \`true\` call-site default. Prod ON is the ramp.`,
          }
    );
  }

  return emit(findings);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
