// Compte les requêtes D1 d'une invocation. Une instruction exécutée compte pour une ; un lot, pour autant
// d'instructions qu'il contient. Sert à prouver les plafonds (offre gratuite de D1 : 50 requêtes par invocation).
export interface QueryCounter { n: number }

const RUNNERS = new Set(["first", "run", "all", "raw"]);

export function countingDb(db: D1Database, counter: QueryCounter): D1Database {
  const raw = new WeakMap<object, D1PreparedStatement>();
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        if (typeof prop === "string" && RUNNERS.has(prop)) {
          return (...args: unknown[]) => {
            counter.n++;
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return (value as (...a: unknown[]) => unknown).bind(target);
      },
    });
    raw.set(proxy, stmt);
    return proxy;
  };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (prop === "batch") {
        return (stmts: D1PreparedStatement[]) => {
          counter.n += stmts.length;
          return target.batch(stmts.map((s) => raw.get(s) ?? s));
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Clé `_meta` du compteur, présente seulement quand COUNT_QUERIES vaut "1". */
export const QUERIES_META = "passe-plat/d1Queries";
