/* A codec for one kind of file: the compacted region a game's environment is
 * (what is inside a .snapz). README.md beside this file says how it works and why.
 *
 * One source, both directions. The encoder and the decoder are the same walk over
 * the object graph (`walk`, compiled twice through its last argument): what the one
 * writes the other reads, under the same contexts, so they cannot disagree about
 * the model. scripts/region-codec.mjs runs the encoder, and decodes what it made
 * before it keeps it; client/public/snapshot-parts.worker.js runs the decoder.
 *
 * No libc and no allocation: the caller lays the memory out (see "The caller's
 * side" at the end). Input is not trusted to be well formed: a size that does not
 * fit traps, and a segment that decodes to other bytes fails its checksum.
 *
 * Changing anything the walk reads or writes changes the format: raise FORMAT here
 * and in infra/site-objects.mjs. */
typedef unsigned long long u64;
typedef long long i64;
typedef unsigned u32;
typedef unsigned short u16;
typedef unsigned char u8;
#include <wasm_simd128.h>

#define FORMAT 3
#define AI static inline __attribute__((always_inline))
#define API(name) __attribute__((export_name(#name)))
#define likely(x) __builtin_expect(!!(x), 1)
#define unlikely(x) __builtin_expect(!!(x), 0)
#define NEED(x) do { if (unlikely(!(x))) __builtin_trap(); } while (0)

AI u64 rd64(const void*p) { u64 x; __builtin_memcpy(&x, p, 8); return x; }
AI u32 rd32(const void*p) { u32 x; __builtin_memcpy(&x, p, 4); return x; }
AI u32 rd16(const void*p) { u16 x; __builtin_memcpy(&x, p, 2); return x; }
AI void wr64(void*p, u64 x) { __builtin_memcpy(p, &x, 8); }
AI void wr32(void*p, u32 x) { __builtin_memcpy(p, &x, 4); }
AI u64 max64(u64 a, u64 b) { return a > b ? a : b; }

/* ---- The region (Lean's src/runtime/compact.cpp and object.h) ----
 * A header; then every object, 8-aligned, children before parents, in the order a
 * depth-first walk from the root completes them, the root last; then the tail:
 * where the closures' function pointers are, and the libraries they point into.
 * An object is a header word (rc = 0, size, other, tag) and its fields; a pointer
 * is `base` + the target's offset, a scalar is odd. Lean uses a region as it is only at
 * the address `base` says; anywhere else it first rewrites every pointer. So `move_to`
 * gives a region the base it will be loaded at, before it is encoded. */
enum { FIRST = 0x68, H_BASE = 0x50, H_ROOT = 0x60, CLOSURE_BIAS = 0x58 };
enum { CTOR_MAX = 244, CLOSURE = 245, ARRAY = 246, SARRAY = 248, STRING = 249, MPZ = 250, THUNK = 251, TASK = 252, REF = 253 };

/* An object's kind: what its header word says, and what that means for its layout. */
typedef struct { u8 tag, other; u16 cs; u32 slots, raw, rawBytes, base, total; u8 var, app, form, pad; } Kind;
#define MAXK 510
/* The base while decoding: an id that is not a pointer yet is below 2^32, and home can be too. */
#define FAR (1ull << 40)
/* An object the walk is inside of. `from`: the slots before it were an earlier segment's. */
typedef struct { u32 kind, slots, next, from, first, role, strong, weak, prev, spine; u64 at; } Frame;
typedef struct { u64 at, sum; u32 objects, frames, nframes, text; } Segment; /* frames: an offset from the Head; text: how long its strings are together */
typedef struct { /* what every segment's coder reads: the head part, unpacked */
  u64 base, home, bytes, end; /* home: the region's base. base: the one of the words in memory, home or, until finish(), FAR */ u32 headerAt, nk, app, nseg, closures, closuresSeen, maxDepth, maxSlots, maxApps, objects, tailLen, listed;
  Kind K[MAXK + 1]; u16 byHeader[1 << 12]; u8 tailBytes[1 << 16];
  /* then: Segment[nseg + 1], u32 cur[nseg + 1][nk], Frame[] */
} Head;
AI Segment* segs(Head*g) { return (Segment*)(g + 1); }
AI u32* curs(Head*g, u32 s) { return (u32*)(segs(g) + g->nseg + 1) + (u64)s * g->nk; }

AI u32 header_word(const Kind*K) { return K->cs | (u32)K->other << 16 | (u32)K->tag << 24; }
AI u64 obj_size(const u8*p) {
  u8 tag = p[7];
  if (tag == ARRAY) return 24 + 8 * rd64(p + 8);
  if (tag == SARRAY) return (24 + rd64(p + 8) * p[6] + 7) & ~7ull;
  if (tag == STRING) return (32 + rd64(p + 8) + 7) & ~7ull;
  return (rd16(p + 4) + 7) & ~7u;
}

/* ---- Cached fields ----
 * Name, Level and Expr objects end in a field Lean computes from their children: a
 * hash, for an Expr also depth, flags and loose bound variables (Lean: Prelude.lean,
 * Level.lean, Expr.lean, kernel/expr.cpp, runtime/hash.cpp). A quarter of the
 * compressed region is these hashes. They are not sent. The kind says which formula
 * an object of its shape follows; the encoder tries it, and lists the exceptions. */
#define M64 0xc6a4a7935bd1e995ull
AI u64 mix(u64 h, u64 k) { k *= M64; k ^= k >> 47; k ^= M64; h ^= k; return h * M64; }
static u64 murmur(const u8*d, u64 len) {
  u64 h = 11 ^ (len * M64);
  for (; len >= 8; d += 8, len -= 8) { u64 k = rd64(d) * M64; k ^= k >> 47; k *= M64; h ^= k; h *= M64; }
  if (len) { u64 t = 0; for (u64 i = 0; i < len; i++) t |= (u64)d[i] << (8 * i); h ^= t; h *= M64; }
  h ^= h >> 47; h *= M64; return h ^ h >> 47;
}
AI const u8* deref(const u8*R, u64 base, u64 w) { return R + (u32)(w - base); }
AI u64 word(const u8*p, int i) { return rd64(p + 8 * i); }
AI u64 cached(const u8*p) { return word(p, 1 + p[6]); }
AI u64 name_hash(const u8*R, u64 base, u64 w) { return w & 1 ? 1723 : cached(deref(R, base, w)); }
AI u64 level_data(const u8*R, u64 base, u64 w) { return w & 1 ? 2221 : cached(deref(R, base, w)); }
AI u64 string_hash(const u8*R, u64 base, u64 w) { const u8*p = deref(R, base, w); return murmur(p + 32, word(p, 1) - 1); }
#define FLAGS (15ull << 40)
AI u64 depth(u64 d) { return d >> 32 & 255; }
AI u64 range(u64 d) { return d >> 44; }
AI u64 under(u64 r) { return r ? r - 1 : 0; }
AI u64 expr_data(u64 hash, u64 rng, u64 dep, u64 flags) { return (u32)hash | (dep > 255 ? 255 : dep) << 32 | flags | rng << 44; }
enum { F_NONE, F_STR, F_NUM, F_APP, F_BIND, F_CONST, F_SORT, F_BVAR, F_LIT, F_PARAM, F_SUCC, F_MAX, F_IMAX, F_LET, F_PROJ, F_MDATA };
static u64 form_value(u32 form, const u8*R, u64 base, const u8*q) {
  #define E(i) cached(deref(R, base, word(q, i)))
  u64 a = word(q, 1);
  switch (form) {
    case F_STR: return mix(name_hash(R, base, a), string_hash(R, base, word(q, 2)));
    case F_NUM: return mix(name_hash(R, base, a), word(q, 2) >> 1);
    case F_APP: { u64 x = E(1), y = E(2); return expr_data(mix(x, y), max64(range(x), range(y)), max64(depth(x), depth(y)) + 1, (x | y) & FLAGS); }
    case F_BIND: { u64 x = E(2), y = E(3), d = max64(depth(x), depth(y)) + 1; return expr_data(mix(d, mix((u32)x, (u32)y)), max64(range(x), under(range(y))), d, (x | y) & FLAGS); }
    case F_CONST: { u64 h = 7, fl = 0;
      for (u64 l = word(q, 2); !(l & 1); l = word(deref(R, base, l), 2)) { u64 u = level_data(R, base, word(deref(R, base, l), 1)); h = mix(h, (u32)u); fl |= (u >> 32 & 3) << 42; }
      return expr_data(mix(5, mix(name_hash(R, base, a), h)), 0, 0, fl); }
    case F_SORT: { u64 u = level_data(R, base, a); return expr_data(mix(11, (u32)u), 0, 0, (u >> 32 & 3) << 42); }
    case F_BVAR: return expr_data(mix(7, a >> 1), (a >> 1) + 1, 0, 0);
    case F_LIT: { const u8*l = deref(R, base, a); u64 w = word(l, 1); return expr_data(mix(3, l[7] ? string_hash(R, base, w) : w >> 1), 0, 0, 0); }
    case F_PARAM: return (u32)mix(2239, name_hash(R, base, a)) | 1ull << 33;
    case F_SUCC: { u64 u = level_data(R, base, a); return (u32)mix(2243, (u32)u) | (u >> 32 & 3) << 32 | ((u >> 40) + 1) << 40; }
    case F_MAX: case F_IMAX: { u64 x = level_data(R, base, a), y = level_data(R, base, word(q, 2)); return (u32)mix(form == F_MAX ? 2251 : 2267, mix((u32)x, (u32)y)) | ((x | y) >> 32 & 3) << 32 | (max64(x >> 40, y >> 40) + 1) << 40; }
    case F_LET: { u64 x = E(2), y = E(3), z = E(4), d = max64(max64(depth(x), depth(y)), depth(z)) + 1; return expr_data(mix(d, mix((u32)x, mix((u32)y, (u32)z))), max64(max64(range(x), range(y)), under(range(z))), d, (x | y | z) & FLAGS); }
    case F_PROJ: { u64 x = E(3), d = depth(x) + 1; return expr_data(mix(d, mix(name_hash(R, base, a), mix(word(q, 2) >> 1, (u32)x))), range(x), d, x & FLAGS); }
    case F_MDATA: { u64 x = E(2), d = depth(x) + 1; return expr_data(mix(d, (u32)x), range(x), d, x & FLAGS); }
  }
  return 0;
  #undef E
}
/* The formula most objects of a shape follow. */
static u32 usual_form(u32 tag, u32 other, u32 cs) {
  if (other == 2 && cs == 32) return tag == 1 ? F_STR : tag == 2 ? F_NUM : tag == 3 ? F_IMAX : tag == 4 ? F_CONST : tag == 5 ? F_APP : tag == 10 ? F_MDATA : F_NONE;
  if (other == 1 && cs == 24) return tag == 0 ? F_BVAR : tag == 1 ? F_SUCC : tag == 3 ? F_SORT : tag == 4 ? F_PARAM : tag == 9 ? F_LIT : F_NONE;
  if (other == 3 && cs == 41) return tag == 6 || tag == 7 ? F_BIND : F_NONE;
  if (other == 3 && cs == 40) return tag == 11 ? F_PROJ : F_NONE;
  return other == 4 && cs == 49 && tag == 8 ? F_LET : F_NONE;
}

/* ---- Entropy coding ----
 * Everything is a symbol of 16 values under two contexts, a specific one and a
 * general one. Each context has an adaptive cumulative table (15 bits); the mean of
 * the two codes the symbol, by rANS. Bits nothing predicts go to a stream of their
 * own, as they are. */
#ifndef PB
#define PB 15
#endif
#ifndef CB
#define CB 15
#endif
#ifndef UB
#define UB 13
#endif
typedef struct { u32 id[3], meta; } Recent; /* a context's last three answers; meta: its check, and how the first has done */
typedef struct { u32 strong, weak; } AppInfo;
typedef struct {
  u16 P[1 << PB][16] __attribute__((aligned(16))); Recent C[1 << CB]; u32 U[1 << UB][4], LL[1 << 12], MK[1 << 12], FK[1 << 14];
  u64 x; const u8*in,*inEnd,*partEnd; const u32*here; const u8*part; const u8*rin,*rinEnd; u64 rb; int rn; u32*ops; u32 nops, maxOps; u8*rout,*routEnd;
  u32*ex; u32 nex, iex; u32 cur[MAXK + 1], start[MAXK + 1]; Frame*st; u64*slots; AppInfo*apps; u32 sp, sn, done; u64 out;
} Work;

AI u32 h2(u32 a, u32 b) { u32 x = ((a << 13 | a >> 19) ^ b) * 0x9E3779B1u; return x ^ x >> 15; }
AI u32 h3(u32 a, u32 b, u32 c) { return h2(h2(a, b), c); }
static const u16 IDX[16] __attribute__((aligned(16))) = { 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15 };
static const u16 FLOOR[16] __attribute__((aligned(16))) = { 0, 8, 16, 24, 32, 40, 48, 56, 64, 72, 80, 88, 96, 104, 112, 120 };
static const u8 RATE[32] = { 1, 2, 2, 3, 3, 3, 4, 4, 4, 4, 4, 4, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 6 };
/* A part is decoded while it arrives: `here` counts its bytes so far (0: all of them are
 * there). The decoder runs on until it needs one that is not, and waits for it. */
static __attribute__((noinline)) void await_part(Work*s, const u8*until) {
  NEED(until <= s->partEnd); u32 n = (u32)(s->partEnd - s->part);
  if (s->here) while (s->part + (n = __atomic_load_n(s->here, __ATOMIC_SEQ_CST)) < until) __builtin_wasm_memory_atomic_wait32((int*)s->here, (int)n, -1);
  s->inEnd = until + ((s->part + n - until) & ~3);
}
AI void adapt(u16*l, v128_t a, v128_t b, v128_t ta, v128_t tb, u32 most) {
  u32 n = l[0] & 31, r = RATE[n]; if (r > most) r = most;
  wasm_v128_store(l, wasm_i16x8_add(a, wasm_i16x8_shr(wasm_i16x8_sub(ta, a), r)));
  wasm_v128_store(l + 8, wasm_i16x8_add(b, wasm_i16x8_shr(wasm_i16x8_sub(tb, b), r)));
  l[0] = n < 31 ? n + 1 : n; /* entry 0 of a cumulative table is 0: it holds the count instead */
}
AI u32 sym(Work*s, u32 h, u32 g, u32 v, const int enc) {
  u16*l = s->P[h >> (32 - PB)],*k = s->P[g >> (32 - PB)];
  v128_t a = wasm_v128_load(l), b = wasm_v128_load(l + 8), c = wasm_v128_load(k), d = wasm_v128_load(k + 8);
  v128_t x = wasm_u16x8_avgr(a, c), y = wasm_u16x8_avgr(b, d);
  /* 1/256 of the range shared out evenly: no symbol is ever impossible */
  x = wasm_i16x8_add(wasm_i16x8_sub(x, wasm_u16x8_shr(x, 8)), wasm_v128_load(FLOOR));
  y = wasm_i16x8_add(wasm_i16x8_sub(y, wasm_u16x8_shr(y, 8)), wasm_v128_load(FLOOR + 8));
  u16 cum[24] __attribute__((aligned(16))); wasm_v128_store(cum, x); wasm_v128_store(cum + 8, y); cum[0] = 0; cum[16] = 32768;
  if (enc) { NEED(s->nops < s->maxOps); u32 lo = cum[v]; s->ops[s->nops++] = lo << 16 | (cum[v + 1] - lo); }
  else {
    u32 slot = (u32)s->x & 32767; v128_t t = wasm_i16x8_splat((short)slot);
    u32 m = wasm_i8x16_bitmask(wasm_i8x16_narrow_i16x8(wasm_i16x8_gt(x, t), wasm_i16x8_gt(y, t)));
    v = __builtin_ctz((m & 0xfffe) | 0x10000) - 1;
    u32 lo = cum[v]; u64 z = (u64)(cum[v + 1] - lo) * (s->x >> 15) + slot - lo;
    if (z < 1ull << 31) { if (unlikely(s->in >= s->inEnd)) await_part(s, s->in + 4); z = z << 32 | rd32(s->in); s->in += 4; }
    s->x = z;
  }
  v128_t t = wasm_i16x8_splat((short)v), top = wasm_i16x8_splat(32767);
  v128_t ta = wasm_v128_and(wasm_i16x8_gt(wasm_v128_load(IDX), t), top), tb = wasm_v128_and(wasm_i16x8_gt(wasm_v128_load(IDX + 8), t), top);
  adapt(l, a, b, ta, tb, 6); if (k != l) adapt(k, c, d, ta, tb, 5);
  return v;
}
AI u32 byte(Work*s, u32 h, u32 g, u32 v, const int enc) { u32 a = sym(s, h, g, v >> 4, enc); return a << 4 | sym(s, h2(h, a + 1), h2(g, a + 77), v & 15, enc); }
AI u32 bits(Work*s, u32 v, int n, const int enc) {
  if (enc) { s->rb |= (u64)v << s->rn; s->rn += n; if (s->rn >= 32) { NEED(s->rout < s->routEnd); wr32(s->rout, (u32)s->rb); s->rout += 4; s->rb >>= 32; s->rn -= 32; } return v; }
  if (s->rn < n) { NEED(s->rin < s->rinEnd); s->rb |= (u64)rd32(s->rin) << s->rn; s->rin += 4; s->rn += 32; }
  v = (u32)(s->rb & ((1ull << n) - 1)); s->rb >>= n; s->rn -= n; return v;
}
/* A number: its length, the four bits below its top one, the rest as bits. */
AI u64 num(Work*s, u32 h, u32 g, u64 v, const int enc) {
  u32 l = 0, a; if (enc) l = v ? 64 - __builtin_clzll(v) : 0;
  a = sym(s, h, g, l < 15 ? l : 15, enc);
  if (a == 15) { l = 15 + byte(s, h2(h, 99), h2(g, 98), enc ? l - 15 : 0, enc); NEED(l <= 64); } else l = a;
  if (l < 2) return l;
  int r = l - 1, t = r > 4 ? 4 : r; u64 o = 1u << t | sym(s, h2(h, l + 16), h2(g, l + 16), enc ? (u32)(v >> (r - t)) & ((1u << t) - 1) : 0, enc);
  for (r -= t; r > 0;) { int n = r > 24 ? 24 : r; r -= n; o = o << n | bits(s, (u32)(v >> r) & ((1u << n) - 1), n, enc); }
  return o;
}
AI u32 kind_sym(Work*s, u32 h, u32 g, u32 k, const int enc) { u32 a = byte(s, h, g, enc ? (k < 255 ? k : 255) : 0, enc); return likely(a < 255) ? a : 255 + byte(s, h2(h, 5), 6, enc ? k - 255 : 0, enc); }
AI void fixed_bytes(Work*s, u8*p, u32 n, u32 h, const int enc) { u32 a = 0; for (u32 i = 0; i < n; i++) { u32 v = byte(s, h3(h, i, a), h2(h, i), enc ? p[i] : 0, enc); if (!enc) p[i] = v; a = v; } }

AI Recent* recent(Work*s, u32 h) { Recent*b = &s->C[h >> (32 - CB)]; u32 check = (h * 0x9E3779B1u) >> 16; if (b->meta >> 16 != check) { b->id[0] = b->id[1] = b->id[2] = 0; b->meta = check << 16; } return b; }
AI int find(Recent*b, u32 id) { return b->id[0] == id ? 0 : b->id[1] == id ? 1 : b->id[2] == id ? 2 : -1; }
AI void touch(Recent*b, u32 id) {
  int at = find(b, id); b->meta = (b->meta & 0xffff0000u) | ((b->meta << 2 | (at == 0 ? 3 : at > 0 ? 1 : 0)) & 15) | 16;
  if (at == 0) return;
  if (at != 1) b->id[2] = b->id[1];
  b->id[1] = b->id[0]; b->id[0] = id;
}

/* ---- The walk ----
 * From the root, depth first, as the compactor wrote the region. At each slot: is it
 * an object not seen yet (then its kind, and the walk goes into it), or one already
 * complete, or a scalar? An object's place in the file is where the walk completes it,
 * so no address is ever sent.
 *
 * An object is known by its id: twice its number, where the objects of a kind are
 * numbered together in file order; a scalar's id is its (odd) word. A reference to
 * a complete object is first looked for among the recent answers of two contexts: the
 * strong one (for an application's argument: the function's head, the position and
 * the argument before) and the weak one (without the argument before). Else its kind,
 * and then: one of four that followed the last target here, or a step from that
 * target, or how far back it is.
 *
 * Symbol: 0 miss of the usual kind, 1 new of the usual kind, 2 new, 3 scalar,
 * 4..6 strong, 8..10 weak, 12 miss.
 *
 * A segment is a run of objects. It starts from the walk's stack at that point (the
 * head part lists it) with empty contexts, so segments decode in any order. A reference
 * into a segment that is not decoded yet stays an id (below 2^32) for finish(). */
AI u32 kind_of(const Head*g, const u8*p);
static u32 form_of(const Head*g, const u8*R, const u8*q, const Kind*K);
AI u32 slots_at(u32 tag) { return tag == ARRAY || tag == CLOSURE ? 24 : 8; }

/* Completes objects until `until` of the segment's are done (s->done, s->out: where it stands). */
AI void walk(Head*g, Work*s, u8*R, u32*addr, u64 limit, u32 until, const int enc) {
  const u64 base = g->base; Frame*f = &s->st[s->sp - 1]; u64 out = s->out;
  for (u32 done = s->done; done < until;) {
    const Kind*K = &g->K[f->kind];
    if (f->next < f->slots) {
      const u32 i = f->next++, si = K->var ? 0 : i, loc = h2(f->kind * 32 + si, 1); u32 c1, c2;
      if (K->app) { if (i == 0) { c1 = h3(f->strong, f->spine, 11); c2 = h3(f->weak, f->spine, 12); } else { c1 = f->strong; c2 = f->weak; } }
      else { c1 = h3(loc, f->prev, 3); c2 = h3(loc, f->role, 4); }
      Recent*b1 = recent(s, c1),*b2 = recent(s, c2); const u32 m1 = b1->meta & 31, m2 = b2->meta & 31;
      u32*usualNew = &s->FK[h2(c2, 9) >> 18],*usualMiss = &s->MK[loc >> 20];
      u64 w = 0; u32 id = 0, what = 0, k = 0;
      if (enc) {
        w = rd64(R + (u32)f->at + slots_at(K->tag) + 8ull * i);
        int j1, j2;
        if (w & 1) { id = (u32)w; j1 = find(b1, id); j2 = find(b2, id); what = w >> 32 ? 3 : j1 >= 0 ? 4 + j1 : j2 >= 0 ? 8 + j2 : 3; }
        else { const u8*t = deref(R, base, w); k = kind_of(g, t);
          if (w - base >= out) what = k == *usualNew ? 1 : 2;
          else { id = rd32(t) * 2; j1 = find(b1, id); j2 = find(b2, id); what = j1 >= 0 ? 4 + j1 : j2 >= 0 ? 8 + j2 : k == *usualMiss ? 0 : 12; } }
      }
      what = sym(s, h3(loc, m1, m2), h3(c2, m1 & 3, 21), what, enc);
      if (what >= 4 && what < 12) { if (!enc) { NEED((what & 3) < 3); id = what < 8 ? b1->id[what - 4] : b2->id[what - 8]; } }
      else if (what == 0 || what == 12) {
        if (what) { k = kind_sym(s, h2(loc, 31), h2(c2, 32), k, enc); NEED(k < g->nk); *usualMiss = k; } else k = *usualMiss;
        const Kind*T = &g->K[k];
        u32*ll = &s->LL[h2(loc, k) >> 20], last = *ll ? *ll : T->base,*u = s->U[h2(k, last) >> (32 - UB)], how = 0, d = 0; const u32 t = id / 2;
        if (enc) {
          while (how < 4 && u[how] != id) how++;
          if (how == 4) { u32 back = s->cur[k] - t, step = t > last ? t - last : last - t; if (step <= back || T->total <= 64) { how = t > last ? step == 1 ? 7 : 4 : 5; d = step; } else { how = 6; d = back; } }
        }
        how = sym(s, h3(k, loc, 41), h2(k, 42) ^ h2(u[0] ? 1 : 0, f->role), how, enc);
        if (how < 4) id = u[how];
        else { d = how == 7 ? 1 : (u32)num(s, h3(k, loc, 50 + how), h3(k, f->role, 60 + how), d, enc); if (!enc) id = (how == 5 ? last - d : how == 6 ? s->cur[k] - d : last + d) * 2; how = 3; }
        for (; how > 0; how--) u[how] = u[how - 1];
        u[0] = id; *ll = id / 2;
      }
      else if (what == 3) { w = num(s, h3(loc, f->role, 61), h3(loc, f->prev, 62), w >> 1, enc) << 1 | 1; id = (u32)w; }
      else {
        NEED(what < 3);
        if (what == 2) { k = kind_sym(s, h2(loc, 33), h2(c2, 34), k, enc); NEED(k < g->nk); *usualNew = k; } else k = *usualNew;
        const Kind*T = &g->K[k]; u64 n = T->slots;
        if (T->tag == ARRAY) n = num(s, h2(loc, 71), h2(c2, 72), enc ? rd64(deref(R, base, w) + 8) : 0, enc);
        NEED(s->sn + n <= g->maxSlots && f + 1 < s->st + g->maxDepth);
        Frame*c = f + 1; c->kind = k; c->slots = (u32)n; c->next = c->from = 0; c->prev = 0; c->at = w - base; c->first = s->sn; s->sn += (u32)n;
        if (T->app && K->app && i == 0) { c->role = f->role; c->strong = f->strong; c->weak = f->weak; c->spine = f->spine + 1; }
        else { c->role = K->app ? c2 : loc; c->strong = c1; c->weak = c2; c->spine = 0; }
        f = c; continue;
      }
      if (!enc) { if (id & 1) { if (what != 3) w = id; } else { NEED(id / 2 <= g->objects); u32 a = addr[id / 2]; w = a ? base + 8ull * a : id; } s->slots[f->first + i] = w; }
      touch(b1, id); touch(b2, id); f->prev = id;
      if (K->app && i == 0) { u32 r = id / 2 - s->start[g->app]; if (!(id & 1) && r < s->cur[g->app] - s->start[g->app]) { f->strong = s->apps[r].strong; f->weak = s->apps[r].weak; } else { f->strong = h2(id, 81); f->weak = h2(id, 82); } }
      continue;
    }
    /* every slot is known: the object is complete, and its place is `out` */
    const u32 k = f->kind, tag = K->tag, n = f->slots, number = s->cur[k]++; u32 sum = h2(k, 101); u64 size = 8; done++;
    NEED(number < K->base + K->total && out + slots_at(tag) + 8ull * n + K->raw <= limit);
    u8*q = R + (u32)out,*z = q + 8;
    if (!enc) { wr32(q, 0); wr32(q + 4, header_word(K)); addr[number] = (u32)(out >> 3); }
    if (tag == ARRAY) { if (!enc) { wr64(z, n); wr64(z + 8, n); } z += 16; }
    else if (tag == CLOSURE) { fixed_bytes(s, z, 16, h2(k, 111), enc); z += 16; } /* function, arity, count, and padding that is not always 0 */
    if (!enc) for (u32 i = f->from; i < n; i++) wr64(z + 8 * i, s->slots[f->first + i]);
    z += 8 * n;
    if (tag == STRING || tag == SARRAY) {
      u64 len = num(s, h2(f->role, 121), h2(k, 122), enc ? rd64(q + 8) : 0, enc), at = tag == STRING ? 32 : 24, total = len * (tag == STRING ? 1 : K->other);
      NEED(len <= limit && total <= limit && out + at + total <= limit && (tag == SARRAY || len > 0));
      size = (at + total + 7) & ~7ull; u8*c = q + at;
      if (!enc) { wr64(q + 8, len); wr64(q + 16, len); if (total) wr64(q + size - 8, 0); }
      if (tag == STRING) sum = number * 2; /* finish() has its bytes: they come beside the segments */
      else for (u64 i = 0; i < total; i++) { u32 x = byte(s, h2(k, 141), h2(k, 142), enc ? c[i] : 0, enc); if (!enc) c[i] = x; }
    } else {
      u32 form = K->form, off = 0;
      if (enc) { if (K->raw >= 8 && tag <= CTOR_MAX) { u32 y = form_of(g, R, q, K); if (y != form) { s->ex[s->nex++] = done; s->ex[s->nex++] = form = y; } } }
      else { if (unlikely(s->iex < s->nex && s->ex[s->iex] == done)) { form = s->ex[s->iex + 1]; s->iex += 2; } NEED(!form || K->raw >= 8); wr32(q, form); /* finish() computes it */ }
      if (form) off = 8;
      if (K->raw > off) {
        u32 m = K->rawBytes - off; if (!enc) wr64(z + K->raw - 8, 0);
        if (m <= 2) for (u32 i = 0; i < m; i++) { u8*c = z + off + i; u32 y = enc ? *c : 0, a = sym(s, h3(k, i, 162), h3(f->role, i, 163), y < 15 ? y : 15, enc); if (a == 15) a = byte(s, h3(k, i, 164), 165, y, enc); if (!enc) *c = a; }
        else fixed_bytes(s, z + off, m, h3(k, off, 161), enc);
      }
      size = (u64)(z - q) + K->raw;
    }
    const u64 at = out; out += size; u32 r = 0;
    if (K->app) { r = number - s->start[k]; NEED(r < g->maxApps); u32 h = h2(f->weak, 5); s->apps[r].weak = h; s->apps[r].strong = h2(h, f->prev); sum = h; }
    s->sn = f->first;
    if (f == s->st) { NEED(done == until); s->sp = 0; s->done = done; s->out = out; return; } /* the root */
    f--; const u32 i = f->next - 1; if (!enc) s->slots[f->first + i] = base + at;
    f->prev = sum | 1;
    if (g->K[f->kind].app && i == 0) { if (K->app) { f->strong = s->apps[r].strong; f->weak = s->apps[r].weak; } else { f->strong = h2(sum, 83); f->weak = h2(sum, 84); } }
  }
  s->sp = (u32)(f - s->st) + 1; s->done = until; s->out = out;
}

/* ---- The caller's side ----
 * Memory is the caller's: a Head with room behind it, the region, `addr` (a u32 per
 * object and one more: where each object is), and a Work per coder at a time
 * (work_bytes). Every pointer handed in is 16-aligned. The decoder's calls: read_head;
 * decode_begin and decode_step, for any segments at once, each in its own Work; finish, in order, for a
 * segment that is decoded and has every one before it finished; finish_tail. */

AI u32 rotl(u32 x, int n) { return x << n | x >> (32 - n); }
/* Of the bytes of a finished segment. Against damage and mistakes, not against people. */
static u64 checksum(const u8*p, u64 n) {
  u64 a = 1, b = 2, c = 3, d = 4, i = 0;
  #define STEP(h, o) h = (h ^ rd64(p + i + o)) * 0x9E3779B97F4A7C15ull, h ^= h >> 29
  for (; i + 32 <= n; i += 32) { STEP(a, 0); STEP(b, 8); STEP(c, 16); STEP(d, 24); }
  for (; i < n; i++) a = mix(a, p[i]);
  #undef STEP
  return mix(mix(mix(a, b), c), d);
}
AI u32 header_slot(const Head*g, u32 h) { u32 at = (h * 0x9E3779B1u) >> 20; while (g->byHeader[at] && header_word(&g->K[g->byHeader[at]]) != h) at = (at + 1) & 4095; return at; }
AI u32 kind_of(const Head*g, const u8*p) { return g->byHeader[header_slot(g, rd32(p + 4))]; }
/* What a header word says about the layout, or 0 when no object has it. */
static int describe(Kind*K, u32 h) {
  u32 cs = h & 0xffff, other = h >> 16 & 255, tag = h >> 24;
  K->tag = tag; K->other = other; K->cs = cs; K->slots = K->raw = K->rawBytes = 0; K->var = K->app = K->form = 0;
  if (tag <= CTOR_MAX) { if (cs < 8 + 8 * other) return 0; K->slots = other; K->rawBytes = cs - 8 - 8 * other; K->form = usual_form(tag, other, cs); K->app = K->form == F_APP; }
  else if (tag == CLOSURE) { if (cs < 24 || cs & 7) return 0; K->slots = (cs - 24) / 8; }
  else if (tag == ARRAY || tag == STRING || tag == SARRAY) K->var = 1;
  else if (tag == THUNK || tag == TASK || tag == REF) { if (cs < 16) return 0; K->slots = 1; K->rawBytes = cs - 16; }
  else if (tag == MPZ) { if (cs < 16) return 0; K->rawBytes = cs - 8; }
  else return 0;
  K->raw = (K->rawBytes + 7) & ~7u;
  return 1;
}

/* A segment's coder, at its start. */
static void begin(Head*g, Work*s, u32 seg) {
  for (u32 i = 0; i < 1 << PB; i++) { wasm_v128_store(s->P[i], wasm_i16x8_shl(wasm_v128_load(IDX), 11)); wasm_v128_store(s->P[i] + 8, wasm_i16x8_shl(wasm_v128_load(IDX + 8), 11)); }
  __builtin_memset(s->C, 0, (u64)((u8*)&s->x - (u8*)s->C));
  s->rb = 0; s->rn = 0; s->nex = s->iex = 0; s->nops = 0; s->sn = 0; s->done = 0;
  __builtin_memcpy(s->cur, curs(g, seg), 4 * g->nk); __builtin_memcpy(s->start, s->cur, 4 * g->nk);
  s->st = (Frame*)(s + 1); s->slots = (u64*)(s->st + g->maxDepth); s->apps = (AppInfo*)(s->slots + g->maxSlots);
  const Segment*S = segs(g) + seg; const Frame*from = (const Frame*)((const u8*)g + S->frames); NEED(S->nframes && S->nframes <= g->maxDepth);
  for (u32 i = 0; i < S->nframes; i++) { Frame*f = s->st + i; __builtin_memset(f, 0, sizeof *f); f->kind = from[i].kind; f->slots = from[i].slots; f->next = from[i].next; f->from = from[i].from; f->at = from[i].at; f->first = s->sn; NEED((u64)s->sn + f->slots <= g->maxSlots); s->sn += f->slots; }
  s->sp = S->nframes; s->out = S->at;
}
API(work_bytes) u32 work_bytes(Head*g) { return (sizeof(Work) + g->maxDepth * sizeof(Frame) + g->maxSlots * 8 + g->maxApps * sizeof(AppInfo) + 15) & ~15u; }

/* -- decoding -- */

typedef struct { const u8*p,*end; } In;
AI u64 get(In*in) { u64 v = 0; for (int n = 0; n < 64; n += 7) { NEED(in->p < in->end); u8 c = *in->p++; v |= (u64)(c & 127) << n; if (!(c & 128)) return v; } __builtin_trap(); }
AI const u8* take(In*in, u64 n) { NEED(n <= (u64)(in->end - in->p)); const u8*p = in->p; in->p += n; return p; }

/* The head part, into a Head of `room` bytes. The region's size, or 0: not a head this decoder reads. */
API(read_head) u32 read_head(Head*g, u32 room, const u8*p, u32 len) {
  if (len < 24 || rd64(p) != 0x006870617267344cull /* "L4graph\0" */ || p[8] != FORMAT || checksum(p, len - 8) != rd64(p + len - 8)) return 0;
  In in = { p + 9, p + len - 8 };
  __builtin_memset(g, 0, sizeof *g);
  g->base = FAR; g->home = rd64(take(&in, 8)); g->bytes = get(&in); g->end = get(&in); g->nk = (u32)get(&in); NEED(g->nk <= MAXK && g->bytes < 1ull << 32 && g->end <= g->bytes);
  u32 number = 1;
  for (u32 k = 1; k < g->nk; k++) { Kind*K = &g->K[k]; NEED(describe(K, rd32(take(&in, 4)))); K->base = number; K->total = (u32)get(&in); NEED(K->total < 1u << 30 && number < 1u << 30); number += K->total; if (K->app) g->app = k; }
  g->objects = number - 1; g->nseg = (u32)get(&in); g->maxDepth = (u32)get(&in); g->maxSlots = (u32)get(&in);
  NEED(g->nseg < 1u << 16 && g->maxDepth < 1u << 24 && g->maxSlots < 1u << 28);
  u32 used = sizeof(Head) + (g->nseg + 1) * (sizeof(Segment) + 4 * g->nk); used = (used + 7) & ~7u; NEED(used <= room);
  u64 at = 0;
  for (u32 k = 0; k < g->nk; k++) curs(g, 0)[k] = g->K[k].base;
  for (u32 i = 0; i <= g->nseg; i++) {
    Segment*S = segs(g) + i; at += get(&in) * 8; S->at = at; NEED(at <= g->end); S->sum = rd64(take(&in, 8)); S->objects = (u32)get(&in);
    S->text = (u32)get(&in);
    if (i) for (u32 k = 1; k < g->nk; k++) { u32 n = (u32)get(&in); curs(g, i)[k] = curs(g, i - 1)[k] + n; if (k == g->app && n > g->maxApps) g->maxApps = n; }
    S->nframes = (u32)get(&in); S->frames = used; NEED(S->nframes <= g->maxDepth && used + (u64)S->nframes * sizeof(Frame) <= room);
    for (u32 j = 0; j < S->nframes; j++) { Frame*f = (Frame*)((u8*)g + used) + j; f->kind = (u32)get(&in); NEED(f->kind < g->nk); f->slots = g->K[f->kind].tag == ARRAY ? (u32)get(&in) : g->K[f->kind].slots; f->next = (u32)get(&in); f->from = (u32)get(&in); NEED(f->next <= f->slots && f->from <= f->next); f->at = get(&in) * 8; NEED(f->at + slots_at(g->K[f->kind].tag) + 8ull * f->slots <= g->end); }
    used += S->nframes * sizeof(Frame);
  }
  NEED(segs(g)[g->nseg].at == g->end && segs(g)[0].at == FIRST);
  g->closures = (u32)get(&in); g->listed = (u32)get(&in); g->tailLen = (u32)get(&in); NEED(g->tailLen <= sizeof g->tailBytes);
  NEED(g->end + (g->listed ? 4 + 8ull * g->closures : 0) + g->tailLen == g->bytes);
  __builtin_memcpy(g->tailBytes, take(&in, g->tailLen), g->tailLen); g->headerAt = (u32)(in.p - p); (void)take(&in, FIRST); /* the region's header: write_header copies it */
  return (u32)g->bytes;
}
API(write_header) void write_header(Head*g, u8*R, const u8*head) { __builtin_memcpy(R, head + g->headerAt, FIRST); }
API(segments) u32 segments(Head*g) { return g->nseg; }
API(objects) u32 objects(Head*g) { return g->objects; }
API(segment_at) u32 segment_at(Head*g, u32 seg) { return (u32)segs(g)[seg].at; }
API(text_bytes) u32 text_bytes(Head*g, u32 seg) { return segs(g)[seg].text; }

/* A segment's objects, at their places in the region: decode_begin, then decode_step until
 * it answers 0. In steps, because an engine replaces a function by its optimized code
 * between calls, not within one. The part is the `len` bytes at p: a word that says how many
 * come before the code words; the exceptions; the unpredicted bits; the coder's state; the
 * code words, in the order they are read. `room`: for the exceptions, behind the Work. */
API(decode_begin) void decode_begin(Head*g, Work*s, u32 seg, const u8*p, u32 len, const u32*here, u32 room) {
  begin(g, s, seg); const Segment*S = segs(g) + seg;
  s->part = p; s->partEnd = p + len; s->here = here; NEED(len >= 13); await_part(s, p + 4);
  const u32 front = rd32(p); NEED(front >= 13 && front <= len && !((len - front) & 3)); await_part(s, p + front);
  In in = { p + 4, p + front - 8 }; u32 nex = (u32)get(&in), done = 0; NEED(nex <= S->objects && 8ull * nex <= room);
  s->ex = (u32*)((u8*)s + work_bytes(g)); s->nex = 2 * nex;
  for (u32 i = 0; i < nex; i++) { done += (u32)get(&in); s->ex[2 * i] = done; s->ex[2 * i + 1] = (u32)get(&in); }
  s->rin = in.p; s->rinEnd = in.end; NEED(!((in.end - in.p) & 3)); s->x = rd64(in.end); s->in = p + front;
}
API(decode_step) u32 decode_step(Head*g, Work*s, u8*R, u32*addr, u32 seg, u32 objects) {
  const Segment*S = segs(g) + seg; const u32 left = S->objects - s->done;
  walk(g, s, R, addr, S[1].at, s->done + (left < objects ? left : objects), 0);
  if (s->done < S->objects) return 1;
  /* objects still open: what this segment knows of their slots */
  NEED(s->out == S[1].at && s->sp == S[1].nframes); const Frame*next = (const Frame*)((const u8*)g + S[1].frames);
  for (u32 i = 0; i < s->sp; i++) { const Frame*f = s->st + i; NEED(next[i].kind == f->kind && next[i].from <= f->slots); u8*z = R + (u32)next[i].at + slots_at(g->K[f->kind].tag); for (u32 j = f->from; j < next[i].from; j++) wr64(z + 8 * j, s->slots[f->first + j]); }
  return 0;
}
/* Bytes a whole part's exceptions take behind the Work. */
API(exception_bytes) u32 exception_bytes(const u8*p, u32 len) { NEED(len > 4); In in = { p + 4, p + len }; return (u32)get(&in) * 8; }

/* The references into earlier segments, every pointer's base, the strings' bytes (this
 * segment's, one after the other, are at `text`), and the cached fields, in file order (a
 * field needs its children's). 1 when the segment is then what was encoded. */
API(finish) u32 finish(Head*g, u8*R, const u32*addr, u32 seg, const u8*text) {
  const Segment*S = segs(g) + seg; const u8*textEnd = text + S->text; const u64 home = g->home, end = S[1].at; u8*list = R + (u32)g->end + 4;
  for (u64 p = S->at; p < end;) {
    u8*q = R + (u32)p; const u32 tag = q[7], form = rd32(q); u32 n = 0; u64 size = (rd16(q + 4) + 7) & ~7u;
    if (tag <= CTOR_MAX) n = q[6];
    else if (tag == ARRAY || tag == STRING || tag == SARRAY) {
      size = obj_size(q); if (tag == ARRAY) n = (u32)word(q, 1);
      if (tag == STRING) {
        const u32 len = (u32)rd64(q + 8); u32 chars = 0; NEED(len > 0 && len <= (u32)(textEnd - text));
        __builtin_memcpy(q + 32, text, len); for (u32 i = 0; i + 1 < len; i++) chars += (text[i] & 0xc0) != 0x80;
        wr64(q + 24, chars); text += len;
      }
    }
    else if (tag == CLOSURE) { n = (rd16(q + 4) - 24) / 8; if (g->listed) { NEED(g->closuresSeen < g->closures); wr64(list + 8 * g->closuresSeen++, p - CLOSURE_BIAS); } }
    else if (tag >= THUNK) n = 1;
    u8*z = q + slots_at(tag);
    for (u32 i = 0; i < n; i++) { u64 w = rd64(z + 8 * i); if (w & 1) continue; if (!(w >> 32)) { NEED(w / 2 <= g->objects); w = FAR + 8ull * addr[w / 2]; } wr64(z + 8 * i, w - FAR + home); }
    if (form) { wr32(q, 0); wr64(z + 8 * n, form_value(form, R, home, q)); }
    p += size;
  }
  return checksum(R + (u32)S->at, end - S->at) == S->sum;
}
API(finish_tail) u32 finish_tail(Head*g, u8*R) {
  u8*t = R + (u32)g->end; if (g->listed) { NEED(g->closuresSeen == g->closures); wr32(t, g->closures); t += 4 + 8 * g->closures; }
  __builtin_memcpy(t, g->tailBytes, g->tailLen); return checksum(R + (u32)g->end, g->bytes - g->end) == segs(g)[g->nseg].sum;
}

/* -- encoding -- */

AI int is_string(const u8*R, u64 base, u64 w) { return !(w & 1) && deref(R, base, w)[7] == STRING; }
/* An object that ends in a word of its own: what a formula may read as cached. */
AI int has_field(const u8*R, u64 base, u64 w) { if (w & 1) return 0; const u8*p = deref(R, base, w); return p[7] <= CTOR_MAX && rd16(p + 4) >= 16 + 8 * p[6]; }
#define FIELD(i) has_field(R, base, word(q, i))
#define FIELD0(i) ((word(q, i) & 1) || FIELD(i)) /* or the constructor without fields: anonymous, zero */
/* The formula that gives the field this object holds. */
static u32 form_of(const Head*g, const u8*R, const u8*q, const Kind*K) {
  const u64 base = g->base; const u32 usual = K->form; u32 c[2], n = 0; if (usual) c[n++] = usual; if (usual == F_NUM) c[n++] = F_MAX;
  for (u32 i = 0; i < n; i++) {
    int ok = 0; const u32 m = K->slots;
    switch (c[i]) {
      case F_STR: ok = FIELD0(1) && is_string(R, base, word(q, 2)); break;
      case F_NUM: ok = FIELD0(1) && (word(q, 2) & 1); break;
      case F_MAX: case F_IMAX: ok = FIELD0(1) && FIELD0(2); break;
      case F_APP: ok = FIELD(1) && FIELD(2); break;
      case F_BIND: ok = FIELD(2) && FIELD(3); break;
      case F_LET: ok = FIELD(2) && FIELD(3) && FIELD(4); break;
      case F_PROJ: ok = FIELD0(1) && (word(q, 2) & 1) && FIELD(3); break;
      case F_MDATA: ok = FIELD(2); break;
      case F_BVAR: ok = word(q, 1) & 1; break;
      case F_SORT: case F_PARAM: case F_SUCC: ok = FIELD0(1); break;
      case F_LIT: if (!(word(q, 1) & 1)) { const u8*l = deref(R, base, word(q, 1)); ok = l[7] <= 1 && l[6] == 1 && (l[7] ? is_string(R, base, word(l, 1)) : (int)(word(l, 1) & 1)); } break;
      case F_CONST: ok = FIELD0(1); for (u64 l = word(q, 2); ok && !(l & 1);) { const u8*p = deref(R, base, l); ok = p[7] == 1 && p[6] == 2 && rd16(p + 4) == 24 && ((word(p, 1) & 1) || has_field(R, base, word(p, 1))); l = word(p, 2); } break;
    }
    if (ok && form_value(c[i], R, base, q) == word(q, 1 + m)) return c[i];
  }
  return F_NONE;
}

/* Gives the region in R the base `to`: every pointer in it, and its header's two. An mpz's
 * is to its own digits. 0, or why it is not a region this codec takes: prepare's reasons. */
API(move_to) u32 move_to(u8*R, u32 bytes, u64 to) {
  if (bytes < FIRST + 16 || rd32(R) != 0x61656c6f || R[4] != 'n' || to & 7) return 1;
  const u64 base = rd64(R + H_BASE), root = rd64(R + H_ROOT) - base; if (root < FIRST || root > bytes - 8 || root & 7) return 1;
  for (u64 p = FIRST; p <= root;) {
    u8*q = R + (u32)p; const u32 tag = q[7]; const int var = tag == ARRAY || tag == STRING || tag == SARRAY; if (p + (var ? 24 : 8) > bytes) return 2;
    const u64 cs = rd16(q + 4); u64 n = 0, at = slots_at(tag); if (var ? rd64(q + 8) > bytes : cs < 8) return 2;
    if (tag <= CTOR_MAX) n = q[6]; else if (tag == ARRAY) n = rd64(q + 8); else if (tag == CLOSURE) n = cs < 24 ? 0 : (cs - 24) / 8;
    else if (tag == THUNK || tag == TASK || tag == REF) n = 1; else if (tag == MPZ) { n = 1; at = 24; } else if (!var) return 2;
    const u64 size = obj_size(q); if (p + size > bytes || at + 8 * n > size) return 2;
    if (tag == MPZ && rd64(q + 24) != base + p + 32) return 3;
    for (u64 i = 0; i < n; i++) { const u64 w = rd64(q + at + 8 * i); if (w & 1) continue; if (w - base >= bytes) return 3; wr64(q + at + 8 * i, w - base + to); }
    p += size;
  }
  wr64(R + H_BASE, to); wr64(R + H_ROOT, to + root); return 0;
}

/* Reads the region in R, `bytes` long, and lays out segments of about `slice` bytes in the
 * Head, not counting the strings': those are no work for a decoder. The last ones are
 * smaller, down to a third: one thread decodes the last while the others have nothing left
 * to do. Writes each object's number into its rc word: the region is the encoder's from here
 * on. 0, or why this codec does not take the region:
 * 1 not a region, 2 an object it does not know, 3 a pointer it does not know, 4 not in
 * the walk's order, 5 no room. */
API(prepare) u32 prepare(Head*g, u32 room, u8*R, u32 bytes, u32 slice) {
  __builtin_memset(g, 0, sizeof *g);
  if (bytes < FIRST + 16 || rd32(R) != 0x61656c6f || R[4] != 'n') return 1;
  const u64 base = g->base = g->home = rd64(R + H_BASE), root = rd64(R + H_ROOT) - base; g->bytes = bytes;
  if (base >> 60 || base & 7 || root < FIRST || root > bytes - 8 || root & 7) return 1;
  Segment*S = segs(g); u32 nseg = 0; const u32 most = (room - sizeof(Head)) / 4 / sizeof(Segment); u64 p = FIRST, last = 0, work = 0; S[0].at = p; g->nk = 1;
  while (p <= root) {
    last = p;
    const u8*q = R + (u32)p; const u32 tag = q[7]; if (rd32(q)) return 2;
    u32 k = kind_of(g, q);
    if (!k) { if (g->nk > MAXK || !describe(&g->K[g->nk], rd32(q + 4))) return 2; k = g->nk++; g->byHeader[header_slot(g, rd32(q + 4))] = k; if (g->K[k].app) g->app = k; }
    const Kind*K = &g->K[k]; g->K[k].total++;
    if (K->var) { if (p + 24 > bytes) return 2; u64 n = rd64(q + 8); if (n > bytes || rd64(q + 16) != n || (tag == STRING && (n == 0 || p + 32 > bytes))) return 2; }
    const u64 size = obj_size(q); if (p + size > bytes) return 2;
    u64 used = size;
    if (tag == STRING) { u64 n = rd64(q + 8), chars = 0; for (u64 i = 0; i + 1 < n; i++) chars += (q[32 + i] & 0xc0) != 0x80; if (q[31 + n] || chars != rd64(q + 24)) return 2; used = 32 + n; }
    else if (tag == SARRAY) used = 24 + rd64(q + 8) * q[6];
    else if (tag != ARRAY) used = rd16(q + 4);
    if (tag == CLOSURE) g->closures++;
    for (; used < size; used++) if (q[used]) return 2;
    const u32 n = tag == ARRAY ? (u32)rd64(q + 8) : K->slots; const u8*z = q + slots_at(tag);
    for (u32 i = 0; i < n; i++) { u64 w = rd64(z + 8 * i); if (!(w & 1) && (w < base || w - base < FIRST || w - base >= p || w & 7)) return 3; }
    p += size; if (tag == STRING) S[nseg].text += (u32)rd64(q + 8); else work += size;
    const u64 left = (root - (p <= root ? p : root)) / 4;
    if (work >= (left > slice ? slice : left < slice / 3 ? slice / 3 : left) || p > root) { work = 0; S[nseg].sum = checksum(R + (u32)S[nseg].at, p - S[nseg].at); if (++nseg >= most) return 5; S[nseg].at = p; }
  }
  if (last != root) return 1;
  g->nseg = nseg; g->end = p;
  u32 number = 1; for (u32 k = 1; k < g->nk; k++) { g->K[k].base = number; number += g->K[k].total; }
  g->objects = number - 1;
  { /* the tail */
    const u8*t = R + (u32)p; u64 left = bytes - p; S[nseg].sum = checksum(t, left);
    if (left >= 4 + 8ull * g->closures && rd32(t) == g->closures) { u32 i = 0; for (u64 o = FIRST; o < p && !(i & 1u << 31); o += obj_size(R + (u32)o)) if (R[(u32)o + 7] == CLOSURE) i = rd64(t + 4 + 8 * i) == o - CLOSURE_BIAS ? i + 1 : 1u << 31; if (i == g->closures) { g->listed = 1; t += 4 + 8 * i; left -= 4 + 8ull * i; } }
    if (left > sizeof g->tailBytes) return 5;
    __builtin_memcpy(g->tailBytes, t, left); g->tailLen = (u32)left;
  }
  /* number the objects; where each kind stands at every segment */
  u32 used = (u32)((u8*)curs(g, nseg + 1) - (u8*)g); used = (used + 7) & ~7u; if (used > room / 2) return 5;
  u32*cur = curs(g, 0); for (u32 k = 0; k < g->nk; k++) cur[k] = g->K[k].base;
  p = FIRST;
  for (u32 i = 0; i < nseg; i++) {
    u32*next = curs(g, i + 1); __builtin_memcpy(next, curs(g, i), 4 * g->nk);
    for (; p < S[i + 1].at; p += obj_size(R + (u32)p)) { wr32(R + (u32)p, next[kind_of(g, R + (u32)p)]++); S[i].objects++; }
    if (g->app) { u32 n = next[g->app] - curs(g, i)[g->app]; if (n > g->maxApps) g->maxApps = n; }
  }
  /* the walk's stack at every segment's start, by walking without coding */
  Frame*st = (Frame*)((u8*)g + room / 2); const u32 deepest = room / 2 / sizeof(Frame); u32 sp = 0, seg = 0; u64 out = FIRST, slots = 0;
  #define OPEN(o) do { if (sp >= deepest) return 5; const u8*q_ = R + (u32)(o); Frame*f_ = &st[sp++]; __builtin_memset(f_, 0, sizeof *f_); f_->kind = kind_of(g, q_); f_->slots = q_[7] == ARRAY ? (u32)rd64(q_ + 8) : g->K[f_->kind].slots; f_->at = (o); slots += f_->slots; if (slots >= 1u << 28) return 5; if (slots > g->maxSlots) g->maxSlots = (u32)slots; if (sp > g->maxDepth) g->maxDepth = sp; } while (0)
  #define MARK() do { Segment*S_ = S + seg++; S_->frames = used; S_->nframes = sp; if (used + (u64)sp * sizeof(Frame) > room / 2) return 5; Frame*to = (Frame*)((u8*)g + used); for (u32 i_ = 0; i_ < sp; i_++) { to[i_] = st[i_]; to[i_].from = i_ + 1 < sp ? st[i_].next - 1 : st[i_].next; } used += sp * sizeof(Frame); } while (0)
  OPEN(root); MARK();
  while (sp) {
    Frame*f = &st[sp - 1];
    if (f->next < f->slots) { u64 w = rd64(R + (u32)f->at + slots_at(g->K[f->kind].tag) + 8 * f->next++); if (!(w & 1) && w - base >= out) OPEN(w - base); continue; }
    if (f->at != out) return 4;
    out += obj_size(R + (u32)out); slots -= f->slots; sp--;
    if (out == S[seg].at) MARK();
  }
  return out == g->end && seg == nseg + 1 ? 0 : 4;
}

AI u8* put(u8*o, u64 v) { for (; v > 127; v >>= 7) *o++ = (u8)v | 128; *o++ = (u8)v; return o; }
/* The head part. Its size; `R` is prepare's. */
API(write_head) u32 write_head(Head*g, const u8*R, u8*out) {
  u8*o = out; wr64(o, 0x006870617267344cull); o[8] = FORMAT; wr64(o + 9, g->home); o += 17;
  o = put(o, g->bytes); o = put(o, g->end); o = put(o, g->nk);
  for (u32 k = 1; k < g->nk; k++) { const Kind*K = &g->K[k]; wr32(o, header_word(K)); o = put(o + 4, K->total); }
  o = put(o, g->nseg); o = put(o, g->maxDepth); o = put(o, g->maxSlots);
  u64 at = 0;
  for (u32 i = 0; i <= g->nseg; i++) {
    const Segment*S = segs(g) + i; o = put(o, (S->at - at) / 8); at = S->at; wr64(o, S->sum); o = put(o + 8, S->objects); o = put(o, S->text);
    if (i) for (u32 k = 1; k < g->nk; k++) o = put(o, curs(g, i)[k] - curs(g, i - 1)[k]);
    o = put(o, S->nframes);
    for (u32 j = 0; j < S->nframes; j++) { const Frame*f = (const Frame*)((const u8*)g + S->frames) + j; o = put(o, f->kind); if (g->K[f->kind].tag == ARRAY) o = put(o, f->slots); o = put(o, f->next); o = put(o, f->from); o = put(o, f->at / 8); }
  }
  o = put(o, g->closures); o = put(o, g->listed); o = put(o, g->tailLen); __builtin_memcpy(o, g->tailBytes, g->tailLen); o += g->tailLen;
  __builtin_memcpy(o, R, FIRST); o += FIRST; wr64(o, checksum(out, o - out)); return (u32)(o + 8 - out);
}

/* Every string's bytes, the 0 at its end included, in file order; how many they are. */
API(write_text) u32 write_text(Head*g, const u8*R, u8*out) {
  u8*o = out; for (u64 p = FIRST; p < g->end; p += obj_size(R + (u32)p)) { const u8*q = R + (u32)p; if (q[7] == STRING) { __builtin_memcpy(o, q + 32, rd64(q + 8)); o += rd64(q + 8); } }
  return (u32)(o - out);
}

/* Bytes the encoder needs behind a Work, and for its output, for a segment. */
API(encode_bytes) u32 encode_bytes(Head*g, u32 seg) { return (u32)(segs(g)[seg + 1].at - segs(g)[seg].at) * 9 + (1 << 20); }
API(encode) u32 encode(Head*g, Work*s, u8*R, u32 seg, u8*out, u32 room) {
  begin(g, s, seg); const Segment*S = segs(g) + seg; const u32 raw = (u32)(S[1].at - S->at);
  /* behind the Work: the symbols (they are coded last to first), then the unpredicted bits; the exceptions at the end of the output for now */
  s->ops = (u32*)((u8*)s + work_bytes(g)); s->maxOps = 2 * raw + (1 << 15); s->rout = (u8*)(s->ops + s->maxOps + 2); u8*bitsAt = s->rout; s->routEnd = bitsAt + raw + (1 << 18);
  const u32 exRoom = 8 * S->objects; if (room < exRoom + (1 << 16)) return 0; s->ex = (u32*)(out + ((room - exRoom) & ~3u));
  walk(g, s, R, 0, S[1].at, S->objects, 1); if (s->out != S[1].at) return 0;
  if (s->rn) { wr32(s->rout, (u32)s->rb); s->rout += 4; }
  /* rANS into the space the symbols leave, from the back: a code word per symbol at most is less than its entry */
  u8*top = (u8*)(s->ops + s->nops + 2),*b = top; u64 x = 1ull << 31;
  for (u32 i = s->nops; i-- > 0;) { u32 lo = s->ops[i] >> 16, f = s->ops[i] & 0xffff; if (x >= (u64)f << 48) { b -= 4; wr32(b, (u32)x); x >>= 32; } x = (x / f << 15) + x % f + lo; }
  b -= 8; wr64(b, x);
  const u32 ans = (u32)(top - b), rest = (u32)(s->rout - bitsAt); u8*o = put(out + 4, s->nex / 2); u32 done = 0;
  for (u32 i = 0; i < s->nex; i += 2) { u32 d = s->ex[i], form = s->ex[i + 1]; o = put(o, d - done); done = d; o = put(o, form); }
  if ((u64)(o - out) + ans + rest > room) return 0;
  __builtin_memcpy(o, bitsAt, rest); o += rest; wr32(out, (u32)(o + 8 - out)); __builtin_memcpy(o, b, ans); return (u32)(o + ans - out);
}
