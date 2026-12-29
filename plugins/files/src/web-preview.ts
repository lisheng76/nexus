import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { HttpError, randomToken, type HttpServer, type RouteContext } from "@nexus/core";

const prefix = "/api/v1/web-preview";
const lifetime = 5 * 60_000;
const extraTypes: Record<string, string> = {
  ".xhtml": "application/xhtml+xml", ".wasm": "application/wasm", ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
  ".otf": "font/otf", ".avif": "image/avif", ".ico": "image/x-icon", ".bmp": "image/bmp",
  ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".opus": "audio/ogg",
  ".webmanifest": "application/manifest+json", ".ktx2": "image/ktx2", ".cjs": "text/javascript",
};
const allowed = /\.(?:html?|xhtml|m?js|cjs|css|json|webmanifest|wasm|bin|data|mem|xml|svg|png|jpe?g|webp|avif|gif|ico|bmp|woff2?|ttf|otf|mp3|wav|ogg|m4a|aac|opus|mp4|webm|vtt|glb|gltf|obj|mtl|fbx|stl|ply|dae|hdr|exr|tga|ktx2?|dds|basis|drc|glsl|wgsl|vert|frag|vs|fs|shader|atlas|pack|pck)$/i;

function missing(): never { throw new HttpError(404, "PREVIEW_NOT_FOUND", "预览已过期或资源不可用"); }

function validate(asset: string) {
  if (!allowed.test(asset) || asset.split("/").some(s => !s || s.startsWith(".") || /[\\:\x00-\x1f]|[. ]$/.test(s))) missing();
}

// Run this on the machine that owns the files, including for federated reads.
export async function previewFile(root: string, asset: string) {
  validate(asset);
  const file = await realpath(resolve(root, asset)).catch(missing);
  const rel = relative(root, file);
  if (isAbsolute(rel) || rel.split(sep).some(s => s.startsWith(".")) || !allowed.test(file)) missing();
  const info = await stat(file).catch(missing);
  if (!info.isFile()) missing();
  return { file, size: info.size };
}

type Source = { file: string; size: number } | { bytes: Buffer };
type Preview = { owner: string; expires: number; load: (asset: string) => Promise<Source> };

function mapStyles(css: string, root: string) {
  return css.replace(/(\burl\(\s*["']?|@import\s+["'])\/(?!\/)/gi, `$1${root}`);
}

// Keep relative URLs native (including import.meta.url, module imports and CSS).
// Build tools also emit root-relative entry points such as /assets/index.js.
function prepareHtml(html: string, root: string) {
  const mapped = html.replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<[a-z][^>]*>/gi, tag => {
    if (tag.startsWith("<!--")) return tag;
    if (/^<style\b/i.test(tag)) return mapStyles(tag, root);
    const end = tag.indexOf(">") + 1;
    let start = tag.slice(0, end).replace(/(\s(?:src|href|poster)\s*=\s*["']?)\/(?!\/)/gi, `$1${root}`);
    if (/^<img\s/i.test(start) && !/\scrossorigin\b/i.test(start) && /\ssrc\s*=\s*["']?(?!["']|[a-z]+:|\/\/)/i.test(start)) {
      start = start.replace(/^<img/i, '<img crossorigin="anonymous"');
    }
    return start + tag.slice(end);
  });
  // Opaque sandbox origins have no Web Storage. Keep game state in this frame only.
  const init = `<script>(function(){
    const root=${JSON.stringify(root)};
    const local=url=>typeof url==='string' && url.startsWith('/') && !url.startsWith('//') && !url.startsWith(root) ? root+url.slice(1) : url;
    const fetch=window.fetch, open=XMLHttpRequest.prototype.open;
    window.fetch=function(url,...args){return fetch.call(window,local(url),...args)};
    XMLHttpRequest.prototype.open=function(method,url,...args){return open.call(this,method,local(url),...args)};
    // A texture decoded without CORS cannot be uploaded into a WebGL context.
    const src=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');
    Object.defineProperty(HTMLImageElement.prototype,'src',{...src,set(url){
      const value=local(url);
      try {if(!this.crossOrigin && new URL(value,document.baseURI).href.startsWith(location.origin+root))this.crossOrigin='anonymous'}catch{}
      src.set.call(this,value);
    }});
    for(const key of ['localStorage','sessionStorage']){
      try { if(window[key]) continue; } catch {}
      const data=new Map();
      Object.defineProperty(window,key,{configurable:true,value:{
        get length(){return data.size},key(i){return [...data.keys()][i]??null},
        getItem(k){return data.get(String(k))??null},setItem(k,v){data.set(String(k),String(v))},
        removeItem(k){data.delete(String(k))},clear(){data.clear()}
      }});
    }
  })();</script>`;
  return mapped.replace(/^(\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype[^>]*>\s*)?(?:<html\b[^>]*>\s*)?(?:<head\b[^>]*>)?)/i, `$1${init}`);
}

export class WebPreviews {
  private sessions = new Map<string, Preview>();

  constructor(http: HttpServer, mime: (name: string) => string, userId: (rc: RouteContext) => Promise<string>) {
    const manage = async (rc: RouteContext) => {
      const owner = await userId(rc);
      const item = this.sessions.get(rc.params.token);
      if (!item || item.owner !== owner || item.expires <= Date.now()) missing();
      if (rc.req.method === "DELETE") this.sessions.delete(rc.params.token);
      else item.expires = Date.now() + lifetime;
      rc.sendJson(200, { ok: true });
    };
    http.delete(`${prefix}/:token`, manage);
    http.post(`${prefix}/:token`, manage);
    http.get(`${prefix}/:token/*asset`, async rc => {
      const item = this.sessions.get(rc.params.token);
      if (!item || item.expires <= Date.now()) missing();
      let asset: string;
      try {
        asset = rc.params.asset.split("/").map(part => {
          const decoded = decodeURIComponent(part);
          if (decoded.includes("/")) missing();
          return decoded;
        }).join("/");
      } catch { return missing(); }
      validate(asset);
      const source = await item.load(asset).catch(missing);
      const ext = extname(asset).toLowerCase();
      const headers = {
        "content-type": extraTypes[ext] || mime(asset), "cache-control": "no-store",
        "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
        "access-control-allow-origin": "null",
        "content-security-policy": "sandbox allow-scripts allow-pointer-lock; frame-ancestors 'self'; object-src 'none'",
      };
      const root = `${prefix}/${rc.params.token}/`;
      if ([".html", ".htm", ".css"].includes(ext) && ("bytes" in source || source.size <= 32 * 1024 * 1024)) {
        const bytes = "bytes" in source ? source.bytes : await readFile(source.file).catch(missing);
        const text = bytes.toString("utf8");
        const body = ext === ".css" ? mapStyles(text, root) : prepareHtml(text, root);
        rc.res.writeHead(200, headers);
        rc.res.end(body);
      } else if ("bytes" in source) {
        rc.res.writeHead(200, headers);
        rc.res.end(source.bytes);
      } else {
        rc.res.writeHead(200, { ...headers, "content-length": source.size });
        const stream = createReadStream(source.file);
        rc.res.on("close", () => stream.destroy());
        stream.on("error", () => rc.res.destroy()).pipe(rc.res);
      }
    });
  }

  open(owner: string, name: string, load: Preview["load"]) {
    validate(name);
    if (!/\.(?:html?|xhtml)$/i.test(name)) missing();
    const now = Date.now();
    let count = 0;
    for (const [key, item] of this.sessions) {
      if (item.expires <= now) this.sessions.delete(key);
      else if (item.owner === owner) count++;
    }
    if (count >= 24) throw new HttpError(429, "PREVIEW_LIMIT", "请关闭部分网页预览后重试");
    const token = randomToken();
    this.sessions.set(token, { owner, expires: now + lifetime, load });
    return { url: `${prefix}/${token}/${encodeURIComponent(name)}`, session: `${prefix}/${token}` };
  }
}
