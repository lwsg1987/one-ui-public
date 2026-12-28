// Fixed loopback upstreams. No static tree, business logic or state in this process.
import http from 'node:http';
import { pipeline } from 'node:stream/promises';

const api = Number(process.env.ONE_UI_API_PORT || 18216);
const ui = Number(process.env.ONE_UI_FRONT_PORT || 18217);
function reply(res,status) {
  if (res.headersSent || res.destroyed) return res.destroy();
  res.writeHead(status, { 'Content-Type':'application/json', 'Cache-Control':'no-store' });
  res.end(JSON.stringify({error:status===502?'服务暂时不可用，请重试':'请求路径错误'}));
}
function forwardHeaders(source) {
  const headers = { ...source };
  for (const k of ['connection','keep-alive','transfer-encoding','te','trailer','upgrade','proxy-connection',
    'proxy-authorization','proxy-authenticate',...(source.connection||'').toLowerCase().split(',')]) delete headers[k.trim()];
  return headers;
}
http.createServer((req,res)=>{
  try {
    if (!req.url.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) return reply(res,400);
    const url = new URL(req.url,'http://localhost');
    const isApi = url.pathname.startsWith('/api/');
    if (isApi !== req.url.startsWith('/api/')) return reply(res,400);
    const upstream = http.request({
      agent:false, hostname:'127.0.0.1', port:isApi?api:ui,
      method:req.method, path:req.url, headers:forwardHeaders(req.headers),
    }, response => {
      const headers = forwardHeaders(response.headers);
      if (isApi) headers['cache-control']='private, no-store';
      res.writeHead(response.statusCode,headers);
      res.flushHeaders();
      pipeline(response,res).catch(()=>res.destroy());
    });
    upstream.on('error',()=>reply(res,502));
    res.on('close',()=>upstream.destroy());
    req.on('error',()=>upstream.destroy());
    req.pipe(upstream);
  } catch { reply(res,400); }
}).listen(Number(process.env.ONE_UI_EDGE_PORT || 8215),'127.0.0.1');
