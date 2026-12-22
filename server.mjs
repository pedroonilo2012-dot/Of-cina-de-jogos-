import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 44747);
const TOKEN = process.env.MCP_TOKEN || crypto.randomBytes(32).toString('hex');
if (TOKEN.length < 32) throw new Error('MCP_TOKEN precisa ter pelo menos 32 caracteres.');
const PROTOCOL = '2025-03-26';
let editor = null;
let nextId = 1;
const pending = new Map();

const tools = [
  {name:'project_summary',description:'Lê o resumo do projeto aberto na Oficina, incluindo cenas, objetos e dados de jogo.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'list_objects',description:'Lista os objetos de uma cena da Oficina.',inputSchema:{type:'object',properties:{scene:{type:'integer',minimum:0,description:'Índice da cena; padrão 0'}},additionalProperties:false}},
  {name:'create_object',description:'Cria um objeto 2D na cena selecionada.',inputSchema:{type:'object',properties:{scene:{type:'integer',minimum:0},name:{type:'string'},x:{type:'number'},y:{type:'number'},width:{type:'number'},height:{type:'number'},color:{type:'string',description:'Cor hexadecimal, por exemplo #44aa66'},solid:{type:'boolean'},gravity:{type:'boolean'}},required:['name'],additionalProperties:false}},
  {name:'create_primitive_3d',description:'Cria uma primitiva 3D em uma cena 3D. Formatos: caixa, esfera, cilindro, cone, torus, capsula, plano.',inputSchema:{type:'object',properties:{scene:{type:'integer',minimum:0},name:{type:'string'},shape:{type:'string',enum:['caixa','esfera','cilindro','cone','torus','capsula','plano']},x:{type:'number'},y:{type:'number'},z:{type:'number'},width:{type:'number'},height:{type:'number'},depth:{type:'number'},color:{type:'string'},solid:{type:'boolean'}},required:['shape'],additionalProperties:false}},
  {name:'create_tree',description:'Cria uma árvore simples 2D ou 3D conforme a dimensão da cena.',inputSchema:{type:'object',properties:{scene:{type:'integer',minimum:0},x:{type:'number'},y:{type:'number'}},additionalProperties:false}},
  {name:'update_object',description:'Altera posição, tamanho, cor ou colisão de um objeto existente.',inputSchema:{type:'object',properties:{scene:{type:'integer',minimum:0},name:{type:'string'},x:{type:'number'},y:{type:'number'},z:{type:'number'},w:{type:'number'},h:{type:'number'},d:{type:'number'},color:{type:'string'},solid:{type:'boolean'}},required:['name'],additionalProperties:false}},
  {name:'delete_object',description:'Exclui um objeto pelo nome na cena informada.',inputSchema:{type:'object',properties:{scene:{type:'integer',minimum:0},name:{type:'string'}},required:['name'],additionalProperties:false}},
  {name:'add_quest',description:'Adiciona uma missão aos sistemas do projeto.',inputSchema:{type:'object',properties:{title:{type:'string'},description:{type:'string'},objective:{type:'string'},target:{type:'integer',minimum:1},reward:{type:'string'}},required:['title'],additionalProperties:false}},
  {name:'add_inventory_item',description:'Adiciona um item ao inventário do projeto.',inputSchema:{type:'object',properties:{name:{type:'string'},quantity:{type:'integer',minimum:1},item_type:{type:'string',enum:['misc','quest','consumable','weapon','currency']},description:{type:'string'}},required:['name'],additionalProperties:false}},
  {name:'set_script',description:'Define um script JavaScript em um objeto existente. O código será compilado antes de salvar.',inputSchema:{type:'object',properties:{scene:{type:'integer',minimum:0},name:{type:'string'},code:{type:'string'}},required:['name','code'],additionalProperties:false}},
  {name:'create_scene',description:'Cria uma nova cena 2D ou 3D e a seleciona.',inputSchema:{type:'object',properties:{dimension:{type:'integer',enum:[2,3]}},required:['dimension'],additionalProperties:false}}
];

function validateArgs(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'arguments precisa ser um objeto.';
  const props = schema.properties || {};
  if (schema.additionalProperties === false) {
    const extra = Object.keys(args).find(k => !(k in props));
    if (extra) return `Parâmetro não permitido: ${extra}`;
  }
  for (const key of schema.required || []) if (!(key in args)) return `Parâmetro obrigatório ausente: ${key}`;
  for (const [key, value] of Object.entries(args)) {
    const rule = props[key]; if (!rule) continue;
    const ok = rule.type === 'integer' ? Number.isInteger(value) : rule.type === 'number' ? typeof value === 'number' && Number.isFinite(value) : rule.type === 'string' ? typeof value === 'string' : rule.type === 'boolean' ? typeof value === 'boolean' : true;
    if (!ok) return `Tipo inválido para ${key}; esperado ${rule.type}.`;
    if (rule.minimum !== undefined && value < rule.minimum) return `${key} precisa ser maior ou igual a ${rule.minimum}.`;
    if (rule.enum && !rule.enum.includes(value)) return `Valor inválido para ${key}. Opções: ${rule.enum.join(', ')}`;
  }
  return null;
}
function json(res,status,obj){res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','access-control-allow-origin':'*','access-control-allow-headers':'authorization, content-type, mcp-session-id, mcp-protocol-version','access-control-allow-methods':'POST, GET, OPTIONS'});res.end(JSON.stringify(obj));}
function rpcError(id,code,message){return {jsonrpc:'2.0',id,error:{code,message}};}
function rpcResult(id,result){return {jsonrpc:'2.0',id,result};}
function requireEditor(){if(!editor || editor.readyState!==1)throw new Error('Nenhuma Oficina conectada. Abra a Oficina e clique em “Conectar Oficina ao servidor MCP”.');}
function callEditor(tool,args){requireEditor();if(pending.size>=100)throw new Error('Muitas operações simultâneas; tente novamente em instantes.');const id=String(nextId++);return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{pending.delete(id);reject(new Error('Tempo esgotado aguardando resposta da Oficina.'));},20000);pending.set(id,{resolve,reject,timer});editor.send(JSON.stringify({id,tool,args}));});}

const server=http.createServer(async(req,res)=>{
  if(req.method==='OPTIONS'){res.writeHead(204,{'access-control-allow-origin':'*','access-control-allow-headers':'authorization, content-type, mcp-session-id, mcp-protocol-version','access-control-allow-methods':'POST, GET, OPTIONS'});return res.end();}
  if(req.url==='/health' && req.method==='GET')return json(res,200,{ok:true,service:'Oficina MCP Server',editorConnected:!!editor&&editor.readyState===1});
  if(req.url!=='/mcp')return json(res,404,{error:'Not found'});
  const auth=req.headers.authorization||'';
  if(auth!==`Bearer ${TOKEN}`)return json(res,401,{error:'Unauthorized'});
  if(req.method==='GET'){res.writeHead(405,{'allow':'POST','cache-control':'no-store'});return res.end();}
  if(req.method!=='POST')return json(res,405,rpcError(null,-32600,'Method not allowed'));
  const contentType=String(req.headers['content-type']||'');
  if(!contentType.toLowerCase().includes('application/json'))return json(res,415,{error:'Content-Type precisa ser application/json'});
  let body='';for await(const chunk of req){body+=chunk;if(body.length>1_000_000)return json(res,413,{error:'Payload too large'});}
  let msg;try{msg=JSON.parse(body)}catch{return json(res,400,rpcError(null,-32700,'Parse error'));}
  if(msg.method==='notifications/initialized' || msg.method==='notifications/cancelled')return res.writeHead(202,{'cache-control':'no-store'}).end();
  if(msg.method==='initialize')return json(res,200,rpcResult(msg.id,{protocolVersion:PROTOCOL,capabilities:{tools:{listChanged:false}},serverInfo:{name:'oficina-mcp-server',version:'1.3.0'}}));
  if(msg.method==='ping')return json(res,200,rpcResult(msg.id,{}));
  if(msg.method==='tools/list')return json(res,200,rpcResult(msg.id,{tools}));
  if(msg.method==='tools/call'){
    const name=msg.params?.name,args=msg.params?.arguments||{},tool=tools.find(t=>t.name===name);
    if(!tool)return json(res,200,rpcError(msg.id,-32602,'Ferramenta desconhecida'));
    const invalid=validateArgs(tool.inputSchema,args);
    if(invalid)return json(res,200,rpcError(msg.id,-32602,invalid));
    try{const result=await callEditor(name,args);return json(res,200,rpcResult(msg.id,{content:[{type:'text',text:JSON.stringify(result)}],isError:false}));}
    catch(e){return json(res,200,rpcResult(msg.id,{content:[{type:'text',text:e.message}],isError:true}));}
  }
  return json(res,200,rpcError(msg.id,-32601,'Method not found'));
});
const wss=new WebSocketServer({server,path:'/bridge',maxPayload:1_000_000,handleProtocols:(protocols)=>protocols.has('oficina-mcp')?'oficina-mcp':false,verifyClient:(info,done)=>{const offered=String(info.req.headers['sec-websocket-protocol']||'').split(',').map(x=>x.trim());done(offered.includes('oficina-mcp')&&offered.includes('bearer.'+TOKEN),401,'Unauthorized');}});
wss.on('connection',ws=>{if(editor&&editor.readyState===1)editor.close(4001,'Outra Oficina conectou');editor=ws;console.log('[Oficina] Editor conectado.');ws.on('message',raw=>{let packet;try{packet=JSON.parse(raw.toString())}catch{return;}const p=pending.get(String(packet.id));if(!p)return;clearTimeout(p.timer);pending.delete(String(packet.id));if(packet.error)p.reject(new Error(packet.error));else p.resolve(packet.result);});ws.on('close',()=>{if(editor===ws)editor=null;for(const [id,p] of pending){clearTimeout(p.timer);p.reject(new Error('Editor desconectado.'));pending.delete(id);}console.log('[Oficina] Editor desconectado.');});});
server.listen(PORT,HOST,()=>{console.log('\n=== OFICINA MCP SERVER 1.3 ===');console.log(`HTTP:      http://127.0.0.1:${PORT}/mcp`);console.log(`Health:    http://127.0.0.1:${PORT}/health`);console.log(`WebSocket: ws://127.0.0.1:${PORT}/bridge`);console.log('Token configurado via variável de ambiente; não é exibido nos logs.\n');});
