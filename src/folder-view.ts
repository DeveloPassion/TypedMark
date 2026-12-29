import { diskFiles } from "./disk-files";
import { type Reuse, reusing } from "./folder";
import { type Presentation, presentView } from "./present";
import { readModel } from "./validator";

/** One saved view of the collection in a folder. */
export function viewInFolder(
  collectionRoot: string,
  schemaDirectory: string,
  viewId: string,
  language?: string,
  notice?: (message: string) => void,
  reuse: Reuse = {},
): Presentation {
  const { registry, notes } = reusing(schemaDirectory, reuse);
  const files = diskFiles(collectionRoot);
  return presentView({ files, registry, model: readModel(files, registry, { notes }) }, viewId, language, notice);
}
