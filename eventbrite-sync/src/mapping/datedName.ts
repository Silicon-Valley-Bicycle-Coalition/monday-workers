// Same-named classes recur, so an Events item is named for its day: "2027-01-14 Winter Biking".
// A name that already starts with that day is left alone, so a rename can't double it.
// No imports, so scripts/date-event-names.mjs can load it through Node's type stripping.
export function datedName(name: string, classDate: string | null): string {
  if (classDate === null || name.startsWith(`${classDate} `)) return name;
  return `${classDate} ${name}`;
}
