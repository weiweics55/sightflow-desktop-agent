// scripts/add-addfriend-ui.js
const fs = require('fs');

const addFriendHTML = `
      {/* 添加好友 */}
      <div className="settings-card">
        <div className="settings-card-title">添加好友</div>
        <input className="input" id="addfriend-search" placeholder="微信号/手机号" />
        <input className="input" id="addfriend-verify" placeholder="验证消息（可选）" style={{marginTop:8}} />
        <input className="input" id="addfriend-remark" placeholder="备注（可选）" style={{marginTop:8}} />
        <button className="btn btn-primary" id="addfriend-btn" style={{marginTop:8,width:'100%'}}>添加好友</button>
        <div id="addfriend-result" style={{display:'none',marginTop:8}}></div>
      </div>
      <script dangerouslySetInnerHTML={{__html: String.raw\`(function(){
        var s=document.getElementById('addfriend-search');
        var v=document.getElementById('addfriend-verify');
        var r=document.getElementById('addfriend-remark');
        var b=document.getElementById('addfriend-btn');
        var res=document.getElementById('addfriend-result');
        b.onclick=async function(){
          if(!s.value.trim())return;
          b.disabled=true;b.textContent='处理中...';res.style.display='none';
          try{
            var result=await window.electron.invoke('action:addFriend',s.value.trim(),v.value.trim(),r.value.trim());
            res.style.display='block';res.style.padding='8px';res.style.borderRadius='4px';
            if(result.success){res.style.background='#07c16020';res.style.color='#07c160';res.textContent='操作成功';}
            else{res.style.background='#ff444420';res.style.color='#ff4444';res.textContent=result.error||'操作失败';}
          }catch(e){res.style.display='block';res.style.background='#ff444420';res.style.color='#ff4444';res.textContent=String(e);}
          finally{b.disabled=false;b.textContent='添加好友';}
        };
      })()\`}} />
`;

let content = fs.readFileSync('src/renderer/src/App.tsx', 'utf8');

// Find the function AgentPanel line and insert before it
const marker = 'function AgentPanel(): React.JSX.Element {';
const idx = content.indexOf(marker);

if (idx > 0) {
  content = content.slice(0, idx) + addFriendHTML + '\n' + content.slice(idx);
  fs.writeFileSync('src/renderer/src/App.tsx', content, 'utf8');
  console.log('AddFriend UI inserted at position', idx);
} else {
  console.log('Marker not found, looking for alternatives...');
  // Try without type annotation
  const alt = 'function AgentPanel()';
  const idx2 = content.indexOf(alt);
  if (idx2 > 0) {
    content = content.slice(0, idx2) + addFriendHTML + '\n' + content.slice(idx2);
    fs.writeFileSync('src/renderer/src/App.tsx', content, 'utf8');
    console.log('AddFriend UI inserted at position', idx2);
  } else {
    console.log('Cannot find insertion point');
  }
}
