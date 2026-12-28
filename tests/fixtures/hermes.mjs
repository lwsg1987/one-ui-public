#!/usr/bin/env node
import fs from 'node:fs';
const emit=ev=>console.log(JSON.stringify(ev));
emit({type:'text',text:'start'});
if(process.argv.at(-1).includes('hold')) while(!fs.existsSync('/tmp/release'))await new Promise(r=>setTimeout(r,80));
emit({type:'result',text:'answer'});
