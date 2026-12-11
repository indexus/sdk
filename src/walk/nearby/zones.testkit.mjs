// A stub network's readZone, from the children of one zone.
export const readZoneOf = (read) => async (collection, zone, options) =>
  (await read(collection, zone, options)) ?? [];
