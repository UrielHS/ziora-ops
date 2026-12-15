import Link from "next/link";
import { X } from "lucide-react";
import { cn } from "@/components/ui";

type Params = Record<string, string | undefined>;

/** URL de la página con los parámetros dados (sin los vacíos). */
export function hrefWith(basePath: string, sp: Params, changes: Params = {}) {
  const merged = { ...sp, ...changes };
  const qs = new URLSearchParams(Object.entries(merged).filter(([, v]) => v) as [string, string][]).toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

/**
 * Chips de los filtros aplicados, cada uno con su × para quitarlo, y "Limpiar todo".
 * `labels` traduce cada parámetro a texto legible; los que no estén ahí no se muestran (paginación, modales…).
 */
export function ActiveFilters({ basePath, sp, labels, keep = {} }: {
  basePath: string; sp: Params; labels: Record<string, (value: string) => string>; keep?: Params;
}) {
  const active = Object.entries(sp).filter(([k, v]) => v && labels[k] && keep[k] !== v);
  if (!active.length) return null;
  const cleared = Object.fromEntries(Object.keys(labels).map((k) => [k, keep[k] ?? undefined]));
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      <span className="text-faint">Filtrando por:</span>
      {active.map(([k, v]) => (
        <Link key={k} href={hrefWith(basePath, sp, { [k]: keep[k] ?? undefined, page: undefined })}
          className="inline-flex items-center gap-1 rounded-full border border-emerald/40 bg-mint px-2.5 py-1 font-semibold text-emerald hover:bg-white"
          title="Quitar este filtro">
          {labels[k](v!)} <X className="h-3 w-3" />
        </Link>
      ))}
      {active.length > 1 && (
        <Link href={hrefWith(basePath, sp, { ...cleared, page: undefined })} className="text-muted underline">Limpiar todo</Link>
      )}
    </div>
  );
}

/** Selector de una opción como pestañas (enlaces): p. ej. Mías / Todas. */
export function Segmented({ options, current }: { options: { href: string; label: string; value: string }[]; current: string }) {
  return (
    <div className="inline-flex rounded-full border border-line bg-white p-0.5 text-xs font-semibold">
      {options.map((o) => (
        <Link key={o.value} href={o.href}
          className={cn("rounded-full px-3 py-1.5 transition-colors", o.value === current ? "bg-forest text-white" : "text-muted hover:text-ink")}>
          {o.label}
        </Link>
      ))}
    </div>
  );
}
