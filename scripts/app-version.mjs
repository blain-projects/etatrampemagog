#!/usr/bin/env node
// Fichier géré par blain-agent-kit (managed/scripts/app-version.mjs) : ne l'édite pas
// dans l'app, corrige-le dans le kit.
//
// app-version — la version d'une app se calcule depuis l'historique git de main.
// Personne ne l'écrit à la main : ni package.json, ni un agent, ni la bulle.
//
//   node scripts/app-version.mjs                 # → 1.42.7 (HEAD du dépôt courant)
//   node scripts/app-version.mjs --explain       # une ligne par livraison, avec sa classe
//   node scripts/app-version.mjs --json          # { version, units, counts, anchor }
//   options : --repo <dossier> --ref <commit> --since <commit> --units (JSON, une entrée par livraison)
//             --overrides <fichier.json> ({ "<sha>": "minor" | "patch" | "none" | "major" },
//             recalcul ponctuel seulement)
//
// Règle (détail : skill blain-web:versionner-app) :
//   - Une livraison = un commit poussé sur main, ou une PR / branche fusionnée
//     (une seule livraison, de la plus forte classe de ses commits).
//   - Majeure : `type!:`, `BREAKING CHANGE`, ou SHA listé dans app-version.json.
//     Mineure : `feat`. Correctif : tout autre changement livré (fix, perf,
//     refactor, style, build, bulle…). Aucune : docs, tests, CI,
//     chore(catalogue|kit|release|version), montées de version seules, et un
//     commit sans type qui ne touche que de la documentation (.md hors src/ et public/).
//   - Remises à zéro SemVer : une mineure remet le correctif à 0, une majeure les deux.
//   - Départ : l'ancre d'app-version.json (version recalculée le jour de
//     l'ancrage) ; sans ancre, 1.0.0 au premier commit propre du projet.
//
// app-version.json (racine du dépôt, optionnel) :
//   { "anchor": { "sha": "…", "version": "1.42.7", "why": "…" },
//     "since": "<premier commit propre, si l'historique du template est inclus>",
//     "majors": [{ "sha": "…", "why": "refonte …" }] }
// Aucune dépendance : node ≥ 18 et git (historique complet, pas de clone superficiel).

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const opt = (name, dflt) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt
}
const repo = opt('--repo', process.cwd())
const ref = opt('--ref', 'HEAD')
const mode = ['--json', '--explain', '--units'].find((f) => args.includes(f)) || 'version'
const overrides = opt('--overrides') ? JSON.parse(readFileSync(opt('--overrides'), 'utf8')) : {}

const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 64 << 20 }).trim()

// app-version.json : celui du dossier de travail pour HEAD (une ancre pas encore
// commitée compte), celui du commit demandé avec --ref.
function readCfg() {
  if (!args.includes('--ref')) {
    const cfgPath = join(git('rev-parse', '--show-toplevel'), 'app-version.json')
    return existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, 'utf8')) : {}
  }
  try { return JSON.parse(execFileSync('git', ['-C', repo, 'show', `${ref}:app-version.json`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) }
  catch { return {} }
}
const cfg = readCfg()
if (opt('--since')) cfg.since = opt('--since')
const majors = (cfg.majors || []).map((m) => m.sha)
const isMajorSha = (sha) => majors.some((k) => sha.startsWith(k))

// Plage : tout ce qui est atteignable depuis ref, moins l'ancre (déjà comptée
// dans sa version) ou moins l'historique hérité avant `since`.
const range = [ref]
let start = null
if (cfg.anchor) {
  if (!/^\d+\.\d+\.\d+$/.test(cfg.anchor.version || '')) throw new Error('app-version.json : anchor.version doit être X.Y.Z')
  range.push(`^${git('rev-parse', `${cfg.anchor.sha}^{commit}`)}`)
  start = cfg.anchor.version.split('.').map(Number)
} else if (cfg.since) {
  const since = git('rev-parse', `${cfg.since}^{commit}`)
  for (const p of git('rev-list', '--parents', '-n', '1', since).split(' ').slice(1)) range.push(`^${p}`)
}

const SEP = '\x1f', END = '\x1e'
const raw = git('log', '--topo-order', '--reverse', `--format=%H${SEP}%P${SEP}%s${SEP}%b${END}`, ...range)
const commits = raw.split(END).map((r) => r.replace(/^\n/, '')).filter(Boolean).map((r) => {
  const [sha, parents, subject, body] = r.split(SEP)
  return { sha, parents: parents ? parents.split(' ') : [], subject: subject || '', body: body || '' }
})
const bySha = new Map(commits.map((c) => [c.sha, c]))

const RANK = { none: 0, patch: 1, minor: 2, major: 3 }
const NONE_TYPES = new Set(['docs', 'doc', 'test', 'tests', 'ci'])
const NONE_SCOPES = new Set(['catalogue', 'kit', 'release', 'version'])
const PATCH_TYPES = new Set(['fix', 'perf', 'refactor', 'style', 'revert', 'build', 'chore'])
const BUMP_ONLY = /^(bulle: version\b|release:|chore(\([^)]*\))?: (bump|release)\b|bump version\b)/i

// → [classe, raison, typé] ; typé = false quand le sujet ne suit pas la convention.
function classify(c) {
  if (overrides[c.sha]) return [overrides[c.sha], 'reclassé (recalcul)', true]
  if (isMajorSha(c.sha)) return ['major', 'déclarée dans app-version.json', true]
  const s = c.subject.trim()
  if (BUMP_ONLY.test(s)) return ['none', 'montée de version seule', true]
  const m = s.match(/^([\p{L}-]+)(?:\(([^)]*)\))?(!)?\s*:\s*(.*)$/u)
  if ((m && m[3]) || /BREAKING[ -]CHANGE/.test(c.body)) return ['major', 'rupture (! ou BREAKING CHANGE)', true]
  if (m) {
    const type = m[1].toLowerCase(), scope = (m[2] || '').toLowerCase()
    if (NONE_TYPES.has(type)) return ['none', type, true]
    if (type === 'chore' && NONE_SCOPES.has(scope)) return ['none', `chore(${scope})`, true]
    if (type === 'feat' || type === 'feature') return ['minor', 'feat', true]
    if (PATCH_TYPES.has(type)) return ['patch', type, true]
    if (docsOnly(c.sha)) return ['none', `${type}: (préfixe maison), documentation seule`, false]
    return ['patch', `${type}: (préfixe maison)`, false]
  }
  if (docsOnly(c.sha)) return ['none', 'sujet libre, documentation seule', false]
  return ['patch', 'sujet libre', false]
}

// Un commit sans type qui ne touche que de la documentation ne livre rien :
// .md/.mdc/.markdown/.rst hors src/ et public/ (contenu affiché par l'app), ou docs/.
// Le type d'un commit typé fait foi : seul un sujet sans type passe par ce test.
const DOC = /^docs\/|^(?!(.*\/)?(src|public)\/).*\.(md|mdc|markdown|rst)$/i
function docsOnly(sha) {
  return git('diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha).split('\n').filter(Boolean).every((f) => DOC.test(f))
}

// Fusions : une PR ou une branche de travail = une livraison ; une synchro de
// main (« Merge remote-tracking branch 'origin/main' ») n'en est pas une, ses
// commits comptent chacun pour soi.
const SYNC = /^Merge (remote-tracking )?branch '(origin\/)?(main|master)'|^Merge branch '(main|master)' of /
const grouped = new Set()
const groups = new Map()
for (const c of commits) {
  if (c.parents.length < 2 || SYNC.test(c.subject)) continue
  const inner = git('rev-list', c.parents[1], `^${c.parents[0]}`).split('\n').filter((x) => bySha.has(x))
  inner.forEach((x) => grouped.add(x))
  groups.set(c.sha, inner)
}

const units = []
for (const c of commits) {
  if (groups.has(c.sha)) {
    const pr = c.subject.match(/#(\d+)/)
    const label = pr ? `PR #${pr[1]}` : 'branche'
    let best = overrides[c.sha] ? [overrides[c.sha], 'reclassé (recalcul)', true]
      : isMajorSha(c.sha) ? ['major', 'déclarée dans app-version.json', true] : ['patch', 'fusion', true]
    let typed = true
    const inner = groups.get(c.sha).filter((x) => !groups.has(x)).map((x) => bySha.get(x))
    if (!overrides[c.sha] && !isMajorSha(c.sha)) {
      for (const x of inner) {
        const k = classify(x)
        typed = typed && k[2]
        if (RANK[k[0]] > RANK[best[0]]) best = k
      }
    }
    units.push({ sha: c.sha, subject: c.subject, body: c.body.split('\n').find(Boolean) || '', inner: inner.map((x) => x.subject),
      kind: best[0], why: `${label} (${inner.length} commits) → ${best[1]}`, typed })
  } else if (!grouped.has(c.sha) && c.parents.length < 2) {
    const [kind, why, typed] = classify(c)
    units.push({ sha: c.sha, subject: c.subject, kind, why, typed })
  }
}

let [M, m, p] = start || [1, 0, 0]
const counts = { major: 0, minor: 0, patch: 0, none: 0 }
units.forEach((u, i) => {
  if (!start && i === 0) { u.kind = 'base'; u.version = '1.0.0'; return }
  counts[u.kind]++
  if (u.kind === 'major') [M, m, p] = [M + 1, 0, 0]
  else if (u.kind === 'minor') [m, p] = [m + 1, 0]
  else if (u.kind === 'patch') p += 1
  u.version = `${M}.${m}.${p}`
})
const version = units.length || start ? `${M}.${m}.${p}` : '0.0.0'

if (mode === '--json') {
  console.log(JSON.stringify({ version, ref, anchor: cfg.anchor || null, since: cfg.since || null, units: units.length, counts }, null, 1))
} else if (mode === '--units') {
  console.log(JSON.stringify(units, null, 1))
} else if (mode === '--explain') {
  for (const u of units) console.log(`${u.version.padEnd(9)} ${u.sha.slice(0, 7)} ${u.kind.padEnd(5)} ${u.subject.slice(0, 72)}  [${u.why}]`)
  console.log(`\n${version} — ${units.length} livraisons${cfg.anchor ? ` après l'ancre ${cfg.anchor.version}` : ''} : ${counts.major} majeures, ${counts.minor} mineures, ${counts.patch} correctifs, ${counts.none} sans effet`)
} else {
  console.log(version)
}
