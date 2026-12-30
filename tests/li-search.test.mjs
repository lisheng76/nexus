import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSearch, parseResults, webSearch } from '../plugins/agents/src/agentic/web-search.ts';
import { getMcpPool } from '../plugins/agents/src/agentic/mcp-client.ts';
import { BUILTIN_TOOLS } from '../plugins/agents/src/agentic/builtin-tools.ts';

const bing = '<li class="b_algo"><h2><a href="https://example.org/a?a=1&amp;b=2"><strong>中文</strong>示例</a></h2><p>结果&#183;摘要</p></li>';
const so = '<h3 class="res-title"><a href="https://www.so.com/link" data-mdurl="https://example.org/b">备用</a></h3><div class="res-comm-con"><p></p><span data-result-summary>正确摘要</span></div>';

test('parse real destinations, deduplicate and reject non-web links', () => {
  const text = parseResults(bing.repeat(2) + bing.replace('https://','javascript:'), 5, true);
  assert.equal(text, 'Title: 中文示例\nURL: https://example.org/a?a=1&b=2\n结果·摘要');
  assert.equal(parseResults(so, 1, false), 'Title: 备用\nURL: https://example.org/b\n正确摘要');
});

test('coalesce simultaneous requests, isolate users, expire success and recover after cooldown', async () => {
  let clock = 0, calls = 0, backup = 0;
  const search = createSearch([
    {name:'primary',run:async()=>{ if (++calls === 1) throw Error('HTTP 429: too many requests'); return 'ok'; }},
    {name:'secondary',run:async()=>{backup++;return 'fallback';}},
  ], () => clock);
  const ask = () => search(' query ', 3, 'u');
  await Promise.all(Array.from({length:20}, ask));
  await ask(); assert.deepEqual([calls,backup],[1,1]);
  await search('query',3,'other'); assert.equal(backup,2);
  clock=61000; await ask(); assert.deepEqual([calls,backup],[1,3]);
  clock=121001; assert.match(await ask(), /primary/); assert.equal(calls,2);
});

test('a stale hit can be retried via another source without reusing the first cached result',async()=>{
  const lookup=createSearch([{name:'A',run:async()=> 'old'},{name:'B',run:async()=> 'new'}]);
  assert.match(await lookup('same',5,'a'),/old/);
  assert.match(await lookup('same',5,'a',true),/new/);
});

test('real tool switches on 429, skips cooled sources and rejects Exa quota text', async t => {
  let first=0, second=0, exa=0;
  t.mock.method(globalThis,'fetch',async url=>{
    if (String(url).includes('bing.com')) { first++; return new Response('',{status:429,headers:{'retry-after':'60'}}); }
    second++; return new Response(second===1 ? so : '<html>empty</html>');
  });
  t.mock.method(getMcpPool(),'httpRpc', async()=>{
    exa++;return {result:{content:[{type:'text',text:"You've hit Exa's free MCP rate limit. Sign in now"}]}};
  });
  const tool=BUILTIN_TOOLS.find(x=>x.name==='web_search');
  const res=await tool.exec({workspace:'.'},{query:'天气'});
  assert.equal(res.isError,false);assert.match(res.text,/正确摘要/);
  const bad=await tool.exec({workspace:'.'},{query:'文档'});
  assert.equal(bad.isError,true);assert.match(bad.text,/限流/);assert.doesNotMatch(bad.text,/Sign in/);
  await assert.rejects(webSearch('重试',3,'u'));
  assert.deepEqual([first,second,exa],[1,3,1]);
});
