/* What a game's players cannot meet, taken out of its environment one declaration and one
 * lemma of the automation at a time. Mathlib's files mix what a game needs with what it
 * does not, so whole files are a poor measure: for the Linear Algebra Game this leaves
 * 176,000 of 393,000 declarations, and of 899 MB 538. scripts/trim-snapshots.mjs runs it
 * after scripts/trim-region.mjs for a game with a file in wasm/trim; wasm/DEPLOY.md,
 * "Pruned snapshots", says what was measured and compared.
 *
 * It can make a tactic fail or a name unknown. It cannot make a wrong proof pass: all that
 * stays is Mathlib's own, unchanged, so what Lean accepts here it accepts with everything.
 *
 * A declaration is in one of three states:
 *
 *   MEETS    it can stand in a goal: the game's own source names it, or the statement of
 *            something that meets does, or a lemma does that applies to such a goal;
 *   EXISTS   something that stays names it (a proof, a tactic, an instance): Lean may look
 *            it up, but no goal comes to speak of it that way;
 *   neither  it goes.
 *
 * An entry of the automation (a simp lemma, an instance, a norm_num extension, a pattern of
 * grind's) stays when every concept it looks for MEETS: a simp lemma about compact sets is
 * of no use where no goal has a compact set. Then what it brings into a goal meets too, and
 * so on until nothing changes. Last, each theorem about nothing but what stays is kept as
 * well: a player may know it by name.
 *
 * What a game is about is in wasm/trim/<snapshot>.json, by Lean's module names ("A.B" is
 * that module and all below it, "A.B*" all that begin so):
 *
 *   own       the game's modules
 *   subject   modules that stay whole
 *   other     modules of other subjects: nothing in them MEETS (unless the game's own
 *             source names it), it EXISTS or goes; `except` are modules below them that
 *             are not
 *   far       what goes even where Lean's tables of syntax, elaborators and widgets list
 *             it (they still do, and Lean does not run what no syntax of the game leads to):
 *             `names` by the beginning of the declaration's name, `words` anywhere in its
 *             name or module, `macros` anywhere in the name of a macro
 *   names     the declarations that the game's Lean source names, its proofs and hints
 *             included, which the baked region does not hold
 *             (scripts/trim-snapshots.mjs --names <source directory> writes them) */

import { ARRAY, CLOSURE, FIRST, NAME_NUM, NAME_STR, NotTrimmable, STRING, Stack, openRegion, shape } from "./region.mjs";

const EXISTS = 1, MEETS = 2;
const THEOREM = 2, AXIOM = 0; // ConstantInfo's constructors
const IR = "Lean.IR.declMapExt", SIGNATURES = "Lean.Compiler.LCNF.impureSigExt", INSTANCES = "Lean.Meta.instanceExtension";
const moduleName = (path) => path.replace(/^\/lib\/lean\//, "").replace(/\.(olean|ir)(\.\w+)?$/, "").replaceAll("/", ".");

const quote = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NEVER = /$^/;
/** Modules, as the file above names them. */
const modulesOf = (list = []) => (list.length ? new RegExp(`^(${list.map((m) => (m.endsWith("*") ? quote(m.slice(0, -1)) : `${quote(m)}(\\.|$)`)).join("|")})`) : NEVER);
const beginningWith = (list = []) => (list.length ? new RegExp(`^(${list.map(quote).join("|")})`) : NEVER);
const withAny = (list = []) => (list.length ? new RegExp(list.map(quote).join("|")) : NEVER);

// ------------------------------------------------------------ Lean's own side --

/** What every game's tactics and Runner rest on: it EXISTS. */
const SUPPORT = modulesOf(["GameServer", "I18n", "Aesop", "Qq", "Batteries.Tactic", "Batteries.Logic", "Batteries.Classes", "Mathlib.Lean", "Mathlib.Util", "Mathlib.Init", "Mathlib.Logic.Basic", "Mathlib.Logic.Function",
  ...["Omega", "Grind", "Tactics", "Simproc", "MetaTypes", "Meta", "Conv", "RCases", "Ext", "ByCases", "PropLemmas", "Core", "Prelude", "SimpLemmas", "Classical", "Coe", "Notation", "NotationExtra", "TacticsExtra", "Control", "WF", "WFTactics", "Try", "Hints", "Internal"].map((m) => `Init.${m}`)]);
const CORE = modulesOf(["Init", "Std", "Lean"]);
/** Packages whose names serve to write tactics; what their code names does not come into a goal. */
const TOOLS = /^(Lean|Std|Aesop|Qq|Plausible|ProofWidgets|Batteries)\./;
/** Code of Mathlib that is no tactic: what it names shows in its declarations already. */
const NO_TACTIC = /^Mathlib\.(?!(Tactic|Lean|Util)\.)/;
const MACRO = /(^|\.)_aux_.*(macroRules|elabRules)/;

/** The last part of the names Lean makes for a declaration, and looks up by name. */
const GENERATED = new RegExp(`^(${[
  /_?eq_\d+|_?eq_def|_unfold|eq_unfold|_sunfold|congr_simp(_\d+)?|hcongr_\d+|congr_eq_\d+|h?injEq|h?inj|sizeOf_spec|match_\d+|splitter|eta|_proof_\d+/,
  /noConfusion\w*|casesOn|recOn|rec|rec_\d+|below\w*|brecOn\w*|binductionOn|ibelow|ndrec\w*|ctorIdx\w*|toCtorIdx|ctorElim\w*|elim|_sparseCasesOn_\d+|reducedRec\w*/,
  /induct\w*|fun_cases\w*|mutual_induct\w*|_unary|_mutual|_f|partial_correctness|fixpoint_induct|ofNat|mk|_nat|_alt|spec|go/,
  /_simp_\d+|_gcongr_\d+|_cbv_eval_\d+|_aux\w*|_unsafe_rec|_override|_flat_ctor|_arg_\w+|_impl|_implemented_by|_cstage\d|parenthesizer|formatter/,
  /_default|default|_inherited_default\w*|_autoParam\w*/,
].map((r) => r.source).join("|")})$`);
/** The default of a field a structure inherits hangs below a name that is no declaration. */
const DEFAULT = /^_(inherited_default|default|autoParam)/;

// The tables that imported modules fill ("extensions"), by what an entry in them is.
/** Of no use inside a proof: documentation of modules, translations between additive and
 * multiplicative names, the projections of @[simps], what linters read. */
const USELESS = /translations$|moduleDocExt|versoModuleDocExt|Simps\.structureExt|simpsAttr|assertExistsExt|libraryNoteExt|nolintAttr|batteriesLinterExt|aliasExt|CrossRef|deprecatedModule|extraModUses|indirectModUse|notationClassAttr|dontTranslateAttr|recommendedSpelling|registerUnfoldBoundary|deferredCheckExt|errorExplanation|tacticAnalysisExt|higherOrderAttr/;
/** Sets of simp lemmas, each with the keys it is found by. */
const SIMP = /^(Lean\.Meta\.simpExtension|Lean\.Meta\.NormCast\.(pushCastExt|normCastExt\.(up|down|squash))|ext\._@\..*Register.*|ext\._@\..*Basify.*|Lean\.bool_to_prop|Lean\.Elab\.WF\.wfPreprocessSimpExtension|Lean\.Elab\.Tactic\.Do\.SpecAttr\.mvcgenSimpExt|Lean\.Elab\.Tactic\.Omega\.bitvec_to_nat|.*methodSpecsSimpExtension|Lean\.Meta\.Tactic\.BVDecide\.(bvNormalizeExt|symIntToBitVecExt|metaIntToBitVecExt)|Mathlib\.Tactic\.Push\.(pushExt|pullExt))$/;
/** Others with keys: which field of the entry holds them. */
const KEYED = [[/^Lean\.Meta\.instanceExtension$/, 0], [/^Lean\.Meta\.Ext\.extExtension$/, 2], [/unificationHintExtension/, 0]];
const GRIND = /grindExt$|GrindAttrs|grind_/;
const GCONGR = /gcongrExt/;
/** About one theorem: all its statement speaks of is what it needs. */
const BY_STATEMENT = /internalSpecMap|specMap|cbvEvalExt|homoExt|normExt$|functionTheoremsExt|morTheoremsExt|transitionTheoremsExt|lambdaTheoremsExt|^(Continuous|mono|Bound|finiteness|SetLike|finsetNonempty|Matroid|IsMultiplicative|CategoryTheory|Sym2|CStarAlgebra)$|treeTac|opExt/;
const DISPLAY = /appUnexpanderAttribute|delabAttribute/, BY_PATTERN = /positivityExt|normNumExt/, BY_HEAD = /funPropDeclsExt|algebraizeAttr/;
/** Facts about one declaration: they stay and go with it. */
const ABOUT = /exportedAxiomsExt|privateConstKindsExt|impureSigExt|docStringExt|inheritDocStringExt|reducibilityCore|specExtension|monoTypeExt|structureExt|[dD]efeqAttr|protectedExt|eqnInfoExt|projectionFnInfoExt|inlineAttrs|ctorLayoutExt|metaExt|auxRecExt|sparseCasesOn|completionBlackListExt|noConfusionExt|deprecatedAttr|eprecated$|trivialStructureInfo|impureTypeExt|Match\.Extension|noncomputableExt|recExt|congrKindsExt|elabAsElim|implementedByAttr|classExtension|functionSummaries|declRangeExt|assertExists|versoDocString|eqnOptionsExt|funIndInfo|externAttr|nolint|tagExt|methodSpecsAttr|auxParentProj/;
/** Of these, the ones that serve the declaration and not its compiled code. */
const ABOUT_DECLARATION = /exportedAxioms|docString|translations|DocString|eqnInfo|Match|structureExt/;
/** Every other table is read whatever the goal: all it names EXISTS. From these alone, what
 * is far from the game's subject goes: syntax, elaborators, printers, widgets. */
const LISTS_FAR = /macroAttribute|[eE]labAttribute|parserExtension|mkCombinator|unexpander|delabAttribute|formatterAttribute|parenthesizerAttribute|userRpc|moduleRegistry|specializeAttr|exportAttr|specCache|codeAction|CodeAction|Doc/;

// --------------------------------------------- names that compiled code builds --

/** The names that functions build out of strings when they run (what ``foo.bar in the source
 * of a tactic becomes): `{ core, other }`, those of Lean's own functions together, and those
 * of each other function by its name. For the region as it was baked: trimRegion takes out
 * the code that tells. */
export function quotedNames(bytes) {
  const { words, modules, isBoxed, object, header, tag, field, element, length, isArray, children, text, nameParts } = openRegion(bytes);
  const isName = (o) => (header(o) === NAME_STR || header(o) === NAME_NUM) && nameParts(o) !== null;
  const known = new Map(), nameOf = (o) => { let s = known.get(o); if (s === undefined) known.set(o, s = nameParts(o)?.join(".")); return s; };
  const bodies = new Map(), ofCore = new Set(), seen = new Set();
  for (const { path, data } of modules) {
    const entries = object(field(data, 4)), core = CORE.test(moduleName(path));
    for (let i = 0; i < length(entries); i++) {
      const pair = object(element(entries, i)), list = object(field(pair, 1));
      if (!isArray(field(pair, 1)) || nameOf(object(field(pair, 0))) !== IR || seen.has(list)) continue;
      seen.add(list);
      for (let k = 0; k < length(list); k++) {
        const decl = object(element(list, k)), f = nameOf(object(field(decl, 0)));
        if (tag(decl) !== 0 || isBoxed(field(decl, 3)) || bodies.has(f)) continue;
        bodies.set(f, object(field(decl, 3)));
        if (core) ofCore.add(f);
      }
    }
  }

  // Compiled code (Lean.IR.FnBody) read from its start: which variables hold a string, and
  // which a name made of them. A function without arguments has the value its body returns.
  const VDECL = 0, RET = 10, CALL = 6, LITERAL = 11, CONSTRUCTOR = 0, LAST_BODY = 13;
  const found = new Map(), values = new Map();
  const valueOf = (f) => {
    if (values.has(f)) return values.get(f);
    values.set(f, undefined);
    const body = bodies.get(f);
    if (body !== undefined) values.set(f, read(f, body));
    return values.get(f);
  };
  function read(f, start) {
    const variables = new Map(), names = [], todo = [start], done = new Set();
    const argument = (w) => {
      if (isBoxed(w)) return undefined;
      const a = object(w);
      return children(a) === 1 && isBoxed(field(a, 0)) ? variables.get(words[field(a, 0)] >>> 1) : undefined;
    };
    const made = (name) => { names.push(name); return { name }; };
    const expression = (w) => {
      if (isBoxed(w) || isBoxed(field(object(w), 0))) return undefined;
      const e = object(w), first = object(field(e, 0));
      if (tag(e) === LITERAL) return tag(first) === 1 && !isBoxed(field(first, 0)) && tag(object(field(first, 0))) === STRING ? { string: text(object(field(first, 0))) } : undefined;
      if (tag(e) === CONSTRUCTOR && children(e) === 2) return children(first) && !isBoxed(field(first, 0)) && isName(object(field(first, 0))) && nameOf(object(field(first, 0))) === "Lean.Name.anonymous" ? { name: "" } : undefined;
      if (tag(e) !== CALL || !isName(first)) return undefined;
      const callee = nameOf(first), list = object(field(e, 1)), n = length(list);
      if (n === 0) return valueOf(callee);
      const args = Array.from({ length: n }, (_, i) => argument(element(list, i)));
      if (/^Lean\.Name\.(mkStr\d|mkSimple)$/.test(callee)) return args.every((a) => a?.string !== undefined) ? made(args.map((a) => a.string).join(".")) : undefined;
      if (n !== 2 || args[0]?.name === undefined) return undefined;
      if (/^Lean\.Name\.(str|mkStr)(\._override)?$/.test(callee)) return args[1]?.string !== undefined ? made(`${args[0].name && `${args[0].name}.`}${args[1].string}`) : undefined;
      return /^Lean\.Name\.(num|mkNum)(\._override)?$/.test(callee) ? { name: `${args[0].name}.0` } : undefined;
    };
    let result;
    while (todo.length) {
      const body = todo.pop(), n = children(body);
      if (done.has(body)) continue;
      done.add(body);
      if (tag(body) === VDECL && n === 4) {
        const value = expression(field(body, 2));
        if (value) variables.set(words[field(body, 0)] >>> 1, value);
        if (!isBoxed(field(body, 3))) todo.push(object(field(body, 3)));
      } else if (tag(body) === RET && n === 1) result = argument(field(body, 0));
      else for (let i = 0; i < n; i++) {
        if (isBoxed(field(body, i))) continue;
        const part = object(field(body, i));
        if (tag(part) === ARRAY) { // the branches of a case: each with its body
          for (let k = 0; k < length(part); k++) {
            if (isBoxed(element(part, k))) continue;
            const branch = object(element(part, k));
            for (let j = 0; j < children(branch); j++) if (!isBoxed(field(branch, j)) && tag(object(field(branch, j))) <= LAST_BODY && !isName(object(field(branch, j)))) todo.push(object(field(branch, j)));
          }
        } else if (i > 0 && tag(part) <= LAST_BODY && !isName(part)) todo.push(part);
      }
    }
    if (names.length) found.set(f, [...new Set(names)]);
    return result;
  }
  for (const f of bodies.keys()) valueOf(f);
  const core = new Set(), other = new Map();
  for (const [f, names] of found) if (ofCore.has(f)) names.forEach((n) => core.add(n)); else other.set(f, names);
  return { core, other };
}

// ------------------------------------------------------------------ the region --

/** The words of the Lean files' text `source` that are declarations here (`isDeclared`). */
export const namesIn = (source, isDeclared) => [...new Set(source.match(/[\p{L}_][\p{L}\p{N}_'.!?₀-₉]*/gu))].filter(isDeclared).sort((a, b) => (a < b ? -1 : 1));

/** The region without what no player of this game can meet, and what went: `{ region, dropped }`.
 * `rules`: the game's file in wasm/trim. `quoted`: quotedNames of the region as it was
 * baked. `source`: the text of the game's Lean files, to make `names` from; they come back
 * as `names`. The argument's bytes are changed on the way. */
export function pruneRegion(bytes, rules, quoted, { source } = {}) {
  const r = openRegion(bytes), { words, count, modules, toModule, byName, isBoxed, object, header, tag, field, element, length, isArray, next, firstChild, children } = r;
  const elements = function* (list) { for (let i = 0; i < length(list); i++) yield element(list, i); };
  const isObject = (w) => !isBoxed(w);

  // One number per name (the same name can stand in the region more than once): `ids` by
  // object, 0 for what is no name.
  const ids = new Int32Array(count), parent = new Stack(), last = [];
  parent.push(0); last.push(""); parent.push(0); last.push(""); // 1: the anonymous name
  {
    const numbers = new Map(), strings = new Map();
    for (let o = FIRST / 8; o < count; o = next(o)) {
      const h = header(o);
      if (h !== NAME_STR && h !== NAME_NUM) continue;
      const w = field(o, 0), l = field(o, 1);
      let part, before = 1;
      if (h === NAME_NUM) { if (!isBoxed(l)) continue; part = words[l] >>> 1; }
      else {
        if (isBoxed(l) || tag(object(l)) !== STRING) continue;
        part = strings.get(object(l));
        if (part === undefined) strings.set(object(l), part = r.text(object(l)));
      }
      if (isObject(w)) { before = ids[object(w)]; if (!before) continue; } else if (words[w] !== 1) continue;
      const key = `${before}${h === NAME_STR ? "s" : "n"}${part}`;
      let id = numbers.get(key);
      if (id === undefined) { id = parent.n; numbers.set(key, id); parent.push(before); last.push(part); }
      ids[o] = id;
    }
  }
  const total = parent.n, firstBelow = new Int32Array(total), nextBeside = new Int32Array(total);
  for (let id = total - 1; id > 1; id--) { nextBeside[id] = firstBelow[parent.a[id]]; firstBelow[parent.a[id]] = id; }
  const fullName = (id) => { const p = []; for (; id > 1; id = parent.a[id]) p.push(last[id]); return p.reverse().join("."); };

  // The declarations: the objects of name and declaration, and the module.
  const declarations = [], constant = new Int32Array(total).fill(-1); // by a name's number
  {
    const seen = new Set();
    for (const { path, data } of modules) {
      if (isBoxed(field(data, 1))) continue;
      const names = object(field(data, 1)), infos = object(field(data, 2)), module = moduleName(path);
      for (let i = 0; i < length(infos); i++) {
        const name = object(element(names, i));
        if (seen.has(name)) continue;
        seen.add(name);
        if (!ids[name]) throw new NotTrimmable("a declaration's name in it is not one these rules know");
        constant[ids[name]] = declarations.length;
        declarations.push({ name, info: object(element(infos, i)), module });
      }
    }
  }
  const n = declarations.length, constantAt = (o) => constant[ids[o]];
  const names = declarations.map((d) => fullName(ids[d.name])), named = new Map(names.map((s, i) => [s, i]));
  const value = (c) => object(field(declarations[c].info, 0)), typeOf = (c) => object(field(object(field(value(c), 0)), 2));

  // Walks that stop at names. `mark` says which one was at an object last.
  const mark = new Uint32Array(count), pending = new Stack();
  let walk = 0;
  /** The declarations that the object names, each time it does. */
  const namesInside = (start, visit) => {
    walk++;
    mark[start] = walk;
    pending.push(start);
    while (pending.n) {
      const o = pending.a[--pending.n];
      if (ids[o]) { if (constantAt(o) >= 0) visit(constantAt(o)); continue; }
      const at = firstChild(o);
      for (let w = at, end = at + 2 * children(o); w < end; w += 2) if (!isBoxed(w) && mark[object(w)] !== walk) { mark[object(w)] = walk; pending.push(object(w)); }
    }
  };
  const inside = (o) => { const out = []; namesInside(o, (c) => out.push(c)); return out; };

  // What each declaration's statement names, and what the rest of it does.
  const statement = { list: new Stack(1 << 20), from: new Uint32Array(n + 1) }, rest = { list: new Stack(1 << 20), from: new Uint32Array(n + 1) };
  {
    const hit = new Uint32Array(n);
    let part = 0;
    const add = (list, o) => { part++; namesInside(o, (c) => { if (hit[c] !== part) { hit[c] = part; list.push(c); } }); };
    for (let c = 0; c < n; c++) {
      add(statement.list, typeOf(c));
      statement.from[c + 1] = statement.list.n;
      for (let i = 1; i < children(value(c)); i++) if (isObject(field(value(c), i))) add(rest.list, object(field(value(c), i)));
      rest.from[c + 1] = rest.list.n;
    }
  }
  const each = (table, c, visit) => { for (let i = table.from[c]; i < table.from[c + 1]; i++) visit(table.list.a[i]); };
  const spokenOf = (c) => [...statement.list.a.subarray(statement.from[c], statement.from[c + 1])];

  // The tables of the extensions, each list once.
  const tables = []; // { extension, list, module }
  {
    const seen = new Set();
    for (const { path, data } of modules) for (const w of elements(object(field(data, 4)))) {
      const pair = object(w), list = object(field(pair, 1));
      if (!isArray(field(pair, 1)) || seen.has(list)) continue;
      seen.add(list);
      tables.push({ extension: fullName(ids[object(field(pair, 0))]), list, module: moduleName(path) });
    }
  }
  const entriesOf = function* (wanted) { for (const t of tables) if (wanted.test(t.extension)) for (const w of elements(t.list)) if (isObject(w)) yield object(w); };
  const nameOfEntry = (o) => (ids[o] ? o : children(o) && isObject(field(o, 0)) && ids[object(field(o, 0))] ? object(field(o, 0)) : 0);

  // A theorem whose proof the bake left out is an axiom here; one table remembers what it was.
  const isTheorem = new Uint8Array(n), isClass = new Uint8Array(n), isInstance = new Uint8Array(n);
  {
    const was = new Uint8Array(n);
    for (const o of entriesOf(/privateConstKindsExt/)) { const c = constantAt(object(field(o, 0))); if (c >= 0) was[c] = words[field(o, 1)] >>> 1; }
    declarations.forEach((d, c) => { isTheorem[c] = tag(d.info) === THEOREM || (tag(d.info) === AXIOM && was[c] === 1) ? 1 : 0; });
    for (const o of entriesOf(/^Lean\.classExtension$/)) { const c = constantAt(object(field(o, 0))); if (c >= 0) isClass[c] = 1; }
  }

  // ---------------------------------------------------- the automation's entries --

  const entries = []; // { extension, list, module, object, needs }: declarations that have to MEET
  const always = []; //  [extension, declaration]: named in a table that is read whatever the goal
  const about = [], useless = [], code = [];
  {
    /** `global a`, or `scoped ns a`. */
    const unwrap = (o) => object(field(o, children(o) === 2 ? 1 : 0));
    /** The declarations among the keys of a discrimination tree. */
    const inKeys = (o) => { const out = []; for (const w of elements(o)) if (isObject(w)) for (let i = 0; i < children(object(w)); i++) { const f = field(object(w), i); if (isObject(f) && constantAt(object(f)) >= 0) out.push(constantAt(object(f))); } return out; };
    const needsOfSimp = (o) => { // a lemma, a simproc or a definition to unfold
      const e = unwrap(o), w = field(e, 0);
      if (isBoxed(w)) return [];
      const first = object(w);
      if (tag(first) === ARRAY) return inKeys(first);
      if (tag(e) !== 0 || ids[first] || tag(first) >= CLOSURE) return constantAt(first) >= 0 ? [constantAt(first)] : [];
      return isArray(field(first, 0)) ? inKeys(object(field(first, 0))) : inside(e);
    };
    const needsOfPattern = (o) => { // norm_num and positivity: alternatives of keys, somewhere in the entry
      let e = o, down = tag(o) === 1;
      while (!isArray(field(e, 0))) e = object(field(e, children(e) === 2 && isObject(field(e, 1)) && down ? 1 : 0));
      return [...elements(object(field(e, 0)))].filter(isObject).flatMap((w) => (tag(object(w)) === ARRAY ? inKeys(object(w)) : inside(object(w))));
    };
    const needs = (extension) => {
      if (SIMP.test(extension)) return needsOfSimp;
      for (const [wanted, i] of KEYED) if (wanted.test(extension)) return (o) => inKeys(object(field(unwrap(o), i)));
      if (GRIND.test(extension)) return (o) => inside(unwrap(o)).filter((c) => !isTheorem[c]);
      if (GCONGR.test(extension)) return (o) => inside(object(field(unwrap(o), 0)));
      if (BY_STATEMENT.test(extension)) return (o) => inside(o).filter((c) => isTheorem[c]).flatMap(spokenOf);
      if (DISPLAY.test(extension)) return (o) => { const c = named.get(fullName(ids[object(field(unwrap(o), 0))]).replace(/^app\./, "")); return c === undefined ? [] : [c]; };
      if (BY_PATTERN.test(extension)) return needsOfPattern;
      if (BY_HEAD.test(extension)) return (o) => inside(o).slice(0, 1);
      return null;
    };
    for (const table of tables) {
      const { extension, list } = table, rule = extension === IR ? null : needs(extension);
      if (extension === IR) code.push(table);
      else if (USELESS.test(extension)) useless.push(table);
      else if (rule) for (const w of elements(list)) { if (isObject(w)) entries.push({ ...table, object: object(w), needs: [...new Set(rule(object(w)))], names: inside(object(w)) }); }
      else if (ABOUT.test(extension)) about.push(table);
      else if (!/namespacesExt/.test(extension)) for (const w of elements(list)) {
        if (isBoxed(w)) continue;
        const o = object(w), scoped = !ids[o] && tag(o) === 1 && children(o) === 2 && isObject(field(o, 0)) && ids[object(field(o, 0))] && isObject(field(o, 1)); // the namespace is no use of the name
        for (const c of inside(scoped ? object(field(o, 1)) : o)) always.push([extension, c]);
      }
    }
  }
  for (const e of entries) if (e.extension === INSTANCES) for (const c of e.names) if (!e.needs.includes(c) && !isClass[c]) isInstance[c] = 1;

  // An entry also needs the kinds of things its lemma is about: `Finset.sum_add_distrib` a
  // finite set, not only a sum. Those are the types of its arguments that are data.
  {
    const FORALL = 7, LAMBDA = 6, METADATA = 10, APPLICATION = 5, CONSTANT = 4, SORT = 3, INSTANCE_IMPLICIT = 3, DEEP = 12; // Lean.Expr
    const sub = (e, i) => object(field(e, i)), binder = (e) => words[2 * e + 10] & 255;
    const TERM = 0, PROPOSITION = 1, TYPE = 2, forms = new Uint8Array(n);
    for (let c = 0; c < n; c++) {
      let e = typeOf(c);
      while (tag(e) === FORALL || tag(e) === METADATA) e = sub(e, tag(e) === FORALL ? 2 : 1);
      if (tag(e) === SORT) forms[c] = isBoxed(field(e, 0)) || tag(sub(e, 0)) === 0 ? PROPOSITION : TYPE; else forms[c] = TERM;
    }
    const head = (e) => { while (tag(e) === APPLICATION || tag(e) === METADATA) e = sub(e, tag(e) === APPLICATION ? 0 : 1); return tag(e) === CONSTANT ? constantAt(sub(e, 0)) : -1; };
    /** The types in the type `e` of an argument; false when it is a hypothesis. */
    const typesIn = (e, out, depth) => {
      if (depth > DEEP) return true;
      if (tag(e) === METADATA) return typesIn(sub(e, 1), out, depth);
      if (tag(e) === FORALL || tag(e) === LAMBDA) { const a = typesIn(sub(e, 1), out, depth + 1), b = typesIn(sub(e, 2), out, depth + 1); return a && b; }
      const h = head(e);
      if (h >= 0 && forms[h] === PROPOSITION) return false;
      if (h >= 0 && forms[h] === TYPE) out.push(h);
      let data = true;
      for (let x = e; tag(x) === APPLICATION; x = sub(x, 0)) { const a = sub(x, 1), of = head(a); if (of >= 0 && forms[of] === TYPE && !typesIn(a, out, depth + 1)) data = false; }
      return data;
    };
    const known = new Map(), kinds = (c) => {
      let out = known.get(c);
      if (out) return out;
      known.set(c, out = []);
      for (let e = typeOf(c); tag(e) === FORALL || tag(e) === METADATA; e = sub(e, tag(e) === FORALL ? 2 : 1)) {
        if (tag(e) === METADATA || binder(e) === INSTANCE_IMPLICIT) continue;
        const types = [];
        if (typesIn(sub(e, 1), types, 0)) out.push(...types);
      }
      return out;
    };
    for (const e of entries) {
      const subjects = e.names.filter((c) => !e.needs.includes(c) && (isTheorem[c] || isInstance[c]));
      e.needs = [...new Set([...e.needs, ...subjects.flatMap(kinds)])].filter((c) => !isInstance[c]);
    }
  }

  // ------------------------------------------------- what the game's players meet --

  const ownModules = modulesOf(rules.own), subject = modulesOf(rules.subject), others = modulesOf(rules.other?.modules), notOther = modulesOf(rules.other?.except);
  const farName = beginningWith(rules.far?.names), farWord = withAny(rules.far?.words), farMacro = withAny(rules.far?.macros);
  const isOther = (module) => others.test(module) && !notOther.test(module);
  const gameNames = source === undefined ? rules.names : namesIn(source, (s) => named.has(s) && !ownModules.test(declarations[named.get(s)].module));
  const ofGame = gameNames.map((s) => named.get(s)).filter((c) => c !== undefined);
  if (gameNames.length && ofGame.length < 0.9 * gameNames.length) throw new NotTrimmable(`it has ${ofGame.length} of the ${gameNames.length} names that wasm/trim lists for the game: --names <source directory> writes them anew`);

  const state = new Uint8Array(n), on = new Uint8Array(entries.length);
  {
    const other = Uint8Array.from(declarations, (d) => (isOther(d.module) ? 1 : 0));
    const mine = declarations.map((d, c) => c).filter((c) => ownModules.test(declarations[c].module));
    if (!mine.length) throw new NotTrimmable("it has no declaration of the modules that wasm/trim calls the game's own");
    for (const c of ofGame) other[c] = 0;
    for (const c of mine) for (const table of [statement, rest]) each(table, c, (d) => { other[d] = 0; });

    const todo = new Stack();
    const ask = (c, wanted) => {
      if (wanted === MEETS && (isInstance[c] || other[c])) wanted = EXISTS;
      if (state[c] >= wanted) return;
      state[c] = wanted;
      todo.push(c); todo.push(wanted);
    };
    const waiting = new Uint32Array(entries.length), waitsFor = new Map();
    entries.forEach((e, i) => {
      waiting[i] = e.needs.length;
      if (isOther(e.module)) { waiting[i] = 0xffffffff; return; } // never
      for (const c of e.needs) { const l = waitsFor.get(c); if (l) l.push(i); else waitsFor.set(c, [i]); }
    });
    const turnOn = (i) => {
      on[i] = 1;
      for (const c of entries[i].names) { ask(c, EXISTS); each(statement, c, (d) => ask(d, isTheorem[c] || isInstance[c] ? MEETS : EXISTS)); }
    };
    const fields = new Map(); // a structure: what its record names
    for (const o of entriesOf(/(?<!Simps\.)structureExt$/)) if (isObject(field(o, 0)) && constantAt(object(field(o, 0))) >= 0) fields.set(constantAt(object(field(o, 0))), inside(object(field(o, 2))));
    const askGenerated = (id) => {
      for (let k = firstBelow[id]; k; k = nextBeside[k]) {
        if (GENERATED.test(last[k])) { if (constant[k] >= 0) ask(constant[k], EXISTS); else askGenerated(k); }
        else if (constant[k] < 0) for (let j = firstBelow[k]; j; j = nextBeside[j]) if (constant[j] >= 0 && DEFAULT.test(last[j])) ask(constant[j], EXISTS);
      }
    };

    // Where it begins.
    declarations.forEach((d, c) => { if (ownModules.test(d.module) || subject.test(d.module)) ask(c, MEETS); else if (SUPPORT.test(d.module)) ask(c, EXISTS); });
    for (const c of ofGame) ask(c, MEETS);
    const isFar = (c) => farName.test(names[c]) || farWord.test(declarations[c].module) || farWord.test(names[c]);
    for (const [extension, c] of always) if (!LISTS_FAR.test(extension) || !isFar(c)) ask(c, EXISTS);
    const moduleOfCode = new Map();
    for (const { list, module } of code) for (const w of elements(list)) { const f = ids[object(field(object(w), 0))]; if (!moduleOfCode.has(f)) moduleOfCode.set(f, module); }
    const codeIn = new Map([...moduleOfCode].map(([f, module]) => [fullName(f), module]));
    const askQuoted = (s, ofTool) => { const c = named.get(s); if (c !== undefined && !farName.test(s)) ask(c, ofTool(s, c) ? EXISTS : MEETS); };
    for (const s of quoted.core) askQuoted(s, (_, c) => /^(Lean|Std)\./.test(s) && !isClass[c]);
    for (const [f, list] of quoted.other) {
      const module = codeIn.get(f) ?? "", macro = MACRO.test(f); // a macro may extend a tactic that stays, wherever it stands
      if (farMacro.test(f) || (!macro && (NO_TACTIC.test(module) || farWord.test(module) || farWord.test(f)))) continue;
      const elsewhere = macro && (isOther(module) || farWord.test(module));
      for (const s of list) askQuoted(s, () => elsewhere || TOOLS.test(s));
    }
    waiting.forEach((k, i) => { if (!k && !on[i]) turnOn(i); });

    // And what follows from it.
    while (todo.n) {
      const how = todo.a[--todo.n], c = todo.a[--todo.n], inRest = isTheorem[c] || isInstance[c] ? EXISTS : how;
      each(statement, c, (d) => ask(d, how));
      each(rest, c, (d) => ask(d, inRest));
      for (const d of fields.get(c) ?? []) ask(d, how);
      askGenerated(ids[declarations[c].name]);
      if (how === MEETS) for (const i of waitsFor.get(c) ?? []) if (--waiting[i] === 0) turnOn(i);
    }
    const reached = state.slice();
    for (let c = 0; c < n; c++) {
      if (state[c] || !isTheorem[c] || isOther(declarations[c].module)) continue;
      let all = true;
      each(statement, c, (d) => { all &&= reached[d] !== 0; });
      if (all) state[c] = EXISTS;
    }
  }

  // ---------------------------------------------------------------- what goes --

  const GONE = 1, EMPTY = 2, SEEN = 4, flags = new Uint8Array(count);
  const staysNamed = (o) => constant[ids[o]] < 0 || state[constant[ids[o]]] !== 0;

  // The interpreter's functions: those of a declaration that stays, all of Lean's core, what
  // these call, and what Lean's state holds as a closure over its declaration.
  const functions = new Map(), runs = new Uint8Array(total); // by the name's number
  {
    const boxedOf = new Map(), byDeclaration = new Map(), todo = [];
    const core = new Set();
    for (const { list, module } of code) for (const w of elements(list)) {
      const o = object(w), f = ids[object(field(o, 0))], l = functions.get(f);
      if (l) l.push(o); else functions.set(f, [o]);
      byDeclaration.set(o, f);
      if (last[f] === "_boxed") boxedOf.set(parent.a[f], f);
      if (CORE.test(module)) core.add(f);
    }
    const ask = (f) => {
      if (!functions.has(f) || runs[f]) return;
      runs[f] = 1;
      todo.push(f);
      if (boxedOf.has(f)) ask(boxedOf.get(f));
    };
    const owner = (id) => { for (; id > 1; id = parent.a[id]) if (constant[id] >= 0) return constant[id]; return -1; };
    for (const f of functions.keys()) { const c = owner(f); if (c < 0 || state[c] || core.has(f)) ask(f); }
    for (let o = FIRST / 8; o < count; o = next(o)) {
      if (tag(o) !== CLOSURE) continue;
      for (let w = firstChild(o), end = w + 2 * children(o); w < end; w += 2) if (isObject(w) && byDeclaration.has(object(w))) ask(byDeclaration.get(object(w)));
    }
    while (todo.length) for (const start of functions.get(todo.pop())) {
      const inBody = [start];
      while (inBody.length) {
        const o = inBody.pop();
        if (flags[o] & SEEN) continue;
        flags[o] |= SEEN;
        if (ids[o]) { ask(ids[o]); continue; }
        for (let w = firstChild(o), end = w + 2 * children(o); w < end; w += 2) if (isObject(w)) inBody.push(object(w));
      }
    }
  }

  // Which elements each list keeps. An entry leaves its own list, and what it carries leaves
  // the search trees too, where that is an object of its own: three fields or more, for a
  // smaller one may be shared with something else.
  const stays = new Map(); // a list: does this element stay
  for (const { list } of code) stays.set(list, (o) => runs[ids[object(field(o, 0))]] === 1);
  for (const { extension, list } of about) {
    if (extension === SIGNATURES) stays.set(list, (o) => { const f = ids[object(field(o, 0))]; return functions.has(f) ? runs[f] === 1 : staysNamed(object(field(o, 0))); });
    else stays.set(list, (o) => { const name = nameOfEntry(o); return !name || staysNamed(name) || (runs[ids[name]] === 1 && !ABOUT_DECLARATION.test(extension)); });
  }
  for (const { list } of useless) if (length(list)) flags[list] |= EMPTY;
  {
    const carried = ({ object: o }) => {
      const out = [], add = (x) => { if (!ids[x] && tag(x) < CLOSURE && children(x) >= 3) out.push(x); };
      if (ids[o]) return out;
      add(o);
      const k = children(o);
      if (!k || isBoxed(field(o, k - 1))) return out;
      const inner = object(field(o, k - 1));
      if (ids[inner]) return out;
      add(inner);
      if (tag(inner) < CLOSURE && children(inner) === 1 && isObject(field(inner, 0))) add(object(field(inner, 0)));
      return out;
    };
    const kept = new Map(), patterns = new Map();
    entries.forEach((e, i) => {
      if (!kept.has(e.list)) kept.set(e.list, new Set());
      if (on[i]) kept.get(e.list).add(e.object);
      const objects = carried(e);
      if (!on[i]) for (const o of objects) flags[o] |= GONE;
      if (/grindExt$/.test(e.extension)) for (const o of objects) if (children(o) === 8) { const p = object(field(o, 3)); patterns.set(p, patterns.get(p) || on[i] === 1); }
    });
    entries.forEach((e, i) => { if (on[i]) for (const o of carried(e)) flags[o] &= ~GONE; });
    for (const [list, set] of kept) stays.set(list, (o) => set.has(o));
    // grind's index holds copies of its lemmas; a copy shares its patterns, the fourth field, with the one in the list.
    for (let o = FIRST / 8; o < count; o = next(o)) if (header(o) >>> 16 === 8 && isObject(field(o, 3)) && patterns.get(object(field(o, 3))) === false) flags[o] |= GONE;
  }
  const inParallel = new Map(); // a module's declarations: their names
  for (const { data } of modules) {
    for (const i of [1, 3]) if (isObject(field(data, i))) stays.set(object(field(data, i)), staysNamed);
    if (isObject(field(data, 1)) && isObject(field(data, 2))) inParallel.set(object(field(data, 2)), object(field(data, 1)));
  }

  // The other arrays that hold something that goes; found before any array gets shorter, for
  // its length says where the next object begins.
  const inTrees = [];
  for (let o = FIRST / 8; o < count; o = next(o)) {
    if (tag(o) !== ARRAY || stays.has(o) || inParallel.has(o)) continue;
    for (let w = element(o, 0), end = w + 2 * length(o); w < end; w += 2) if (isObject(w) && flags[object(w)] & GONE) { inTrees.push(o); break; }
  }

  // The changes, in place; the declarations first, while the names beside them still stand.
  for (const [infos, list] of inParallel) { let i = 0; const keeps = [...elements(list)].map((w) => staysNamed(object(w))); r.keep(infos, () => keeps[i++]); }
  for (const o of inTrees) r.keep(o, (x) => !(flags[x] & GONE));
  for (const [list, test] of stays) if (!(flags[list] & EMPTY)) r.keep(list, test);
  for (const map of toModule) r.keepKeys(map, (name) => staysNamed(name) || runs[ids[name]] === 1);
  for (const map of byName) r.keepKeys(map, staysNamed);

  // A lemma that goes from a linked list: the list goes on with the next one.
  const LINK = shape(1, 2, 24);
  const follow = (w) => {
    while (!isBoxed(w) && header(object(w)) === LINK && isObject(field(object(w), 0)) && flags[object(field(object(w), 0))] & GONE) w = field(object(w), 1);
    return w;
  };
  const count1 = (a) => a.reduce((k, x) => k + (x ? 1 : 0), 0);
  const dropped = { declarations: n - count1(state), of: n, entries: entries.length - count1(on), functions: functions.size - count1(runs) };
  return { region: r.write({ isGone: (o) => (flags[o] & EMPTY) !== 0, follow, placed: mark.fill(0) }), dropped, names: gameNames };
}
