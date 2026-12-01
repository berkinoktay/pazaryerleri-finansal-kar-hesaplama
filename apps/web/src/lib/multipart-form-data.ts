/**
 * The multipart body of a file upload: the file under `fileField`, then every field whose value
 * is not `undefined`, in the given order. An empty string is sent as an empty part (a caller
 * that wants it left out filters it first), so a form can tell "clear this value" (`''`) apart
 * from "leave it unchanged" (`undefined`).
 *
 * Returning `FormData` from openapi-fetch's `bodySerializer` makes it omit `Content-Type`, so
 * the browser sets it with the right multipart boundary.
 */
export function toMultipartFormData(
  fileField: string,
  file: File,
  fields: Readonly<Record<string, string | undefined>>,
): FormData {
  const formData = new FormData();
  formData.append(fileField, file);
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) formData.append(key, value);
  }
  return formData;
}
