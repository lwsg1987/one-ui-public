#!/usr/bin/env node
if (process.argv.includes('debug')) {console.log(JSON.stringify({models:[]})); process.exit(0);} if(process.argv.includes('--version')) process.exit(0);
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const emit = msg => console.log(JSON.stringify(msg));
let count = 0;
const loaded = new Set();
const active = new Map();
const questions = new Map();
const closing = new Set();
createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params:p,result,error} = JSON.parse(line);
  const reply = value => emit({id,result:value});
  const threadId = p?.threadId;
  appendFileSync('rpc.log', JSON.stringify({pid:process.pid,method,threadId})+'\n');
  if (method === 'initialize') return reply({});
  if (method === 'thread/loaded/list') return reply({data:[...loaded]});
  if (method === 'thread/unsubscribe') {
    if (active.get(threadId)?.text === 'slow-release') {
      closing.add(threadId);
      return setTimeout(() => {
        closing.delete(threadId);
        reply({status:'unsubscribed'});
      }, 500);
    }
    return reply({status:'unsubscribed'});
  }
  if (method === 'thread/resume' && closing.has(threadId)) {
    return emit({id,error:{message:'resume before unsubscribe acknowledgement'}});
  }
  if (['thread/start','thread/resume','thread/fork'].includes(method)) {
    const key = method === 'thread/resume' ? threadId : 'thread-id-' + ++count;
    loaded.add(key);
    return reply({thread:{id:key},modelProvider:p.modelProvider || 'mock'});
  }
  if (!method && questions.has(id)) {
    const q = questions.get(id);
    if (result?.answers?.p?.answers?.[0] === q.text) q.answered = true;
    if (error) appendFileSync('rejected-questions', String(id) + '\n');
    return;
  }
  if (method === 'turn/start') {
    const turnId = 'turn-' + ++count;
    const text = p.input[0].text;
    const job = {threadId,turnId,text};
    active.set(threadId,job);
    if (text === 'hold') {
      const timer = setInterval(async()=>{
        if ((await import('node:fs')).existsSync('/tmp/release')) {
          clearInterval(timer);
          emit({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}});
        }
      },80);
    }
    if (text === 'crash') process.exit(8);
    const delta = (t, v) => emit({method:'item/agentMessage/delta',params:{threadId,turnId:t,itemId:'same',delta:v}});
    delta('old', 'wrong-turn');
    delta(turnId,text);
    if (text === 'late-start') return setTimeout(() => reply({turn:{id:turnId}}), 300);
    reply({turn:{id:turnId}});
    if (text === 'async-choice') {
      job.answered = true;
      return emit({method:'item/completed',params:{threadId,turnId,item:{
        type:'agentMessage',id:'choice',questions:[{id:'p',title:'Choose'}],
      }}});
    }
    if (text === 'close-one') return emit({method:'thread/closed',params:{threadId}});
    if (text === 'oversize') {
      delta(turnId, '界'.repeat(1500000));
      return;
    }
    if (text === 'burst') {
      for (let i = 0; i < 2000; i++) delta(turnId, i + '界');
    }
    emit({method:'item/agentMessage/delta',params:{turnId,itemId:'same',delta:'unrouted'}});
    emit({method:'turn/completed',params:{threadId,turn:{id:'old',status:'completed'}}});
    if (text.startsWith('ask')) {
      const key = 900 + count;
      questions.set(key,job);
      emit({id:key,method:'item/tool/requestUserInput',params:{threadId,turnId,itemId:'q1',
        questions:[{id:'p',question:'private input',isSecret:true}]}});
      if (text === 'ask-limits') {
        for (let offset = 1; offset <= 25; offset++) {
          const duplicate = offset === 1 || offset === 25;
          const extra = key + offset;
          questions.set(extra, { text: 'reject-only' });
          emit({ id: extra, method:'item/tool/requestUserInput', params: {
            threadId, turnId, itemId: duplicate ? 'q1' : 'q' + offset,
            questions: [{ id:'p',question:'fixture',isSecret:true }],
          } });
        }
        const overLimit = key + 26;
        questions.set(overLimit, { text: 'reject-only' });
        emit({ id: overLimit, method:'item/tool/requestUserInput', params: {
          threadId, turnId, itemId: 'extra', questions: [{ id:'p',question:'fixture',isSecret:true }],
        } });
      }
    }
    if (text !== 'hold' && !text.startsWith('ask') && text !== 'stuck') {
      emit({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}});
    }
    return;
  }
  const job = active.get(threadId);
  if (method === 'turn/interrupt' && job?.turnId === p.turnId) {
    reply({});
    if (job.text !== 'stuck') emit({method:'turn/completed',params:{threadId,turn:{id:p.turnId,status:'interrupted'}}});
  }
  if (method === 'turn/steer') {
    if (!job?.answered || job.turnId !== p.expectedTurnId) return emit({id,error:{message:'incorrect route'}});
    // The control ack and terminal notification can share a pipe read.
    process.stdout.write([ {id,result:{}},
      {method:'turn/completed',params:{threadId,turn:{id:job.turnId,status:'completed'}}},
    ].map(msg => JSON.stringify(msg) + '\n').join(''));
  }
});
