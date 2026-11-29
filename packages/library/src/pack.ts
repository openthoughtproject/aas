import type { Json } from '@aas/core';
import { AasFailure } from '@aas/core';
import { checkLibrary, integrityHolds, libraryJson, portablePath } from './model.js';
import { readYaml, writeYaml } from './yaml.js';

/**
 * A library laid out as real files, to read and compare (decision log §72 ruling 3, §74): `library.yaml` is the
 * library with each tool's file contents replaced by the path of a file under `files/`, one per file, at
 * `files/<tool>@<version>/<file>`. Packing it again gives back the library byte for byte. A library changed in the
 * folder no longer carries a signature that holds, so it is refused: changing a library is changing its tools in a
 * project and releasing it again (`aas publish`).
 */

const refuse = (why: string): never => {
  throw new AasFailure('usage.invalid_argument', `The library is refused: ${why}.`, {});
};

type Manifest = { kind: string; name: string; version: number; source?: { files: Record<string, string> } };

/** Where one tool file goes in the unpacked folder. */
function placeOf(m: Manifest, file: string): string {
  return `files/${m.name}@${String(m.version)}/${portablePath(file, `${m.name}'s file`)}`;
}

export function unpackLibrary(text: string): { readonly libraryYaml: string; readonly files: Readonly<Record<string, string>> } {
  const lib = checkLibrary(readYaml(text));
  // Only a library exactly as AAS writes it, and as it was signed: anything else could not be packed back the same.
  if (writeYaml(libraryJson(lib)) !== text) refuse('it is not in the form AAS writes, so it could not be packed back the same');
  if (!integrityHolds(lib)) refuse('it has changed since it was signed');
  const json = libraryJson(lib) as unknown as { manifests: Manifest[] } & Record<string, Json>;
  const files: Record<string, string> = {};
  for (const m of json.manifests) {
    if (m.kind !== 'tool' || m.source === undefined) continue;
    for (const [file, content] of Object.entries(m.source.files)) {
      const place = placeOf(m, file);
      files[place] = content;
      m.source.files[file] = place;
    }
  }
  return { libraryYaml: writeYaml(json), files };
}

/** Packs a folder unpacked by `unpackLibrary` back into the library file, refusing one changed since it was signed. */
export function packLibrary(libraryYaml: string, read: (place: string) => string | null): string {
  const json = readYaml(libraryYaml) as unknown as { manifests?: unknown } & Record<string, Json>;
  if (!Array.isArray(json.manifests)) return refuse('library.yaml has no manifests');
  for (const m of json.manifests as Manifest[]) {
    if (m.kind !== 'tool' || typeof m.source?.files !== 'object') continue;
    for (const [file, place] of Object.entries(m.source.files)) {
      // Each file is where unpack put it, and nowhere else: library.yaml cannot point the packer at another file.
      if (place !== placeOf(m, file)) refuse(`${m.name}'s file ${file} is not at ${placeOf(m, file)}`);
      const content = read(place);
      if (content === null) refuse(`${place} is missing`);
      m.source.files[file] = content as string;
    }
  }
  const changed = 'it has changed since it was signed. To change a library, change its tools in a project and release it again with aas publish';
  let lib: ReturnType<typeof checkLibrary>;
  try {
    lib = checkLibrary(json);
  } catch (e) {
    // An edited file no longer matches its tool's content hash: changed, like any other edit.
    if (e instanceof AasFailure && e.message.includes('content hash')) return refuse(changed);
    throw e;
  }
  if (!integrityHolds(lib)) refuse(changed);
  return writeYaml(libraryJson(lib));
}
