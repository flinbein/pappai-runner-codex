import { request } from 'node:http';

const [socketPath,name] = process.argv.slice(2);
const call = request({socketPath,method:'CONNECT',path:'/stdio/'+name});
call.on('connect',(response,socket,head)=>{
  if (response.statusCode !== 200) { socket.destroy(); process.exitCode = 1; return; }
  if (head.length) process.stdout.write(head);
  process.stdin.pipe(socket);
  socket.pipe(process.stdout,{end:false});
  socket.on('close',()=>process.stdin.pause());
  socket.on('error',()=>{process.exitCode = 1;});
});
call.on('error',()=>{process.exitCode = 1;});
call.end();
