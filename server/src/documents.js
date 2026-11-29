// Documents a form can ask for besides the resume and cover letter (a transcript, a portfolio PDF…). The developer
// uploads one once; HireMe attaches it to every later form that asks for the same kind.

/** The kind of document a question or upload box asks for, or '' when it isn't asking for a document. */
export function docKind(question) {
  const q = String(question || '').toLowerCase();
  if (/transcript/.test(q)) return 'transcript';
  if (/writing sample/.test(q)) return 'writing sample';
  if (/portfolio|work sample|samples? of (your )?work|case stud/.test(q)) return 'portfolio';
  if (/certificat|licen[cs]e/.test(q)) return 'certificate';
  if (/recommendation|reference letter|letter of reference/.test(q)) return 'recommendation letter';
  if (/\b(upload|attach)\b|\bfile\b|\.pdf\b|\bdocument\b/.test(q)) return q.replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 80);
  return '';
}

/** Allowed uploads by their first bytes: PDF, Word, images, plain text. Returns { ext, type } or null. */
export function sniffDoc(buf, name = '') {
  const head = buf.subarray(0, 8);
  if (head.subarray(0, 4).toString() === '%PDF') return { ext: 'pdf', type: 'application/pdf' };
  if (head[0] === 0x50 && head[1] === 0x4b && /\.docx$/i.test(name)) return { ext: 'docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  if (head[0] === 0xd0 && head[1] === 0xcf && /\.doc$/i.test(name)) return { ext: 'doc', type: 'application/msword' };
  if (head[0] === 0x89 && head.subarray(1, 4).toString() === 'PNG') return { ext: 'png', type: 'image/png' };
  if (head[0] === 0xff && head[1] === 0xd8) return { ext: 'jpg', type: 'image/jpeg' };
  if (/\.txt$/i.test(name) && !buf.includes(0)) return { ext: 'txt', type: 'text/plain' };
  return null;
}
