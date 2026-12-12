/** Serializa valores JSON com chaves ordenadas recursivamente, evitando falsos conflitos
 *  quando o PocketBase/Go devolve propriedades em ordens diferentes entre leituras. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const fields = item as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(fields)
        .sort()
        .filter((key) => fields[key] !== undefined)
        .map((key) => [key, fields[key]]),
    );
  });
}
