const fs=require("fs");
const html=fs.readFileSync("/home/juancparadar/runthreshold-app/public/index.html","utf8");
const m=html.match(/<script[^>]*type="module"[^>]*>([\s\S]*?)<\/script>/);
if(m){
  try{ new Function(m[1].replace(/import[^;]+;/g,"")); console.log("JS OK"); }
  catch(e){ console.log("ERROR:", e.message); }
} else { console.log("no encontre el script module"); }
