import { isIP } from 'node:net';
import { invalid } from './errors.mjs';

// Text attachments are decoded in memory. Names are labels only, never paths.
export function textFilePart(part,path) {
  if (!['file','input_file'].includes(part?.type)) return null;
  const file = part.type==='file' ? part.file : part;
  const content = file?.file_data;
  if (typeof content!=='string' || file.file_id!=null || file.file_url!=null)
    invalid(path,'Provide inline file_data. Remote files and file IDs are unavailable.');
  if (/^data:image\//i.test(content)) return null;
  const header=/^data:(?:text\/[\w.+-]+|application\/(?:json|xml|javascript|yaml))(?:;charset=utf-8)?;base64,/i.exec(content);
  const name=typeof file.filename==='string' ? file.filename : '';
  if (!header && !/\.(txt|md|json|csv|xml|py|js|ts|yaml|yml|log)$/i.test(name))
    invalid(path,'Only inline UTF-8 text files and images are supported.');
  const data=content.slice(header?.[0].length ?? 0);
  if (!/^[a-z0-9+/]+={0,2}$/i.test(data) || data.length%4===1) invalid(path,'Invalid base64 file data.');
  let text;
  try { text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(data,'base64')); }
  catch {invalid(path,'Expected a UTF-8 text file.');}
  if (text.includes('\0')) invalid(path,'Binary files are not supported.');
  return {type:'input_text',text:'\nFile '+JSON.stringify(name)+'\n'+text+'\n'};
}

// Normalize image parts to the Responses wire format. Never open a file or
// download an arbitrary URL on the LAN server. Send image content to Codex.
function imageSource(url, field) {
  if (typeof url !== 'string' || !url) invalid(field,'Provide an image URL or base64 image data URL.');
  if (url.startsWith('data:')) {
    const header = /^data:image\/(png|jpe?g|webp|gif);base64,/i.exec(url);
    if (!header) invalid(field,'Use a base64 PNG, JPEG, WebP or GIF data URL.','invalid_image_format');
    const data = url.slice(header[0].length);
    if (!data || data.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))
      invalid(field,'Invalid base64 image data.','invalid_base64_image');
    return url;
  }
  const parsed = URL.parse(url);
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password ||
      !parsed.hostname.includes('.') || isIP(parsed.hostname) || parsed.hostname.startsWith('[') ||
      /\.(localhost|local|internal|lan)\.?$/i.test(parsed.hostname))
    invalid(field,'Use a base64 image data URL or an HTTPS image URL with a public hostname.','invalid_image_url');
  return url;
}

export function imagePart(part, path) {
  if (part?.type==='file') part={...part.file,type:'input_file'};
  let source = part?.image_url;
  if (part?.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string') {
    source = 'data:'+part.mimeType+';base64,'+part.data;
  } else if (part?.type === 'input_file' && typeof part.file_data === 'string' && part.file_data.startsWith('data:image/')) {
    source = part.file_data;
  } else if (!['input_image','image_url'].includes(part?.type)) return null;
  if (part.file_id != null) invalid(path+'.file_id','Send the image as a data URL instead of an uploaded file ID.');
  const detail = part.detail ?? source?.detail ?? 'auto';
  if (!['auto','low','high','original'].includes(detail)) invalid(path+'.detail','Invalid image detail.');
  const image_url = imageSource(typeof source === 'string' ? source : source?.url,path+'.image_url');
  return {type:'input_image',image_url,detail};
}
