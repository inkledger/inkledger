/** Adds `value` to the list `key` has in `groups` (a new one when it has none): never copies the list, however long. */
export function addTo<K, V>(groups: Map<K, V[]>, key: K, value: V): void {
  const list = groups.get(key);
  if (list) list.push(value);
  else groups.set(key, [value]);
}
