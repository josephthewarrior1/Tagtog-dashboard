'use strict';
// Context selects a trusted CRM instance; it never grants access or performs writes.
function parseCrmHandoff(url,required=false){
 const p=url.searchParams,keys=[...p.keys()];
 if(!keys.length&&!required)return null;
 if(keys.some(k=>!['crmClientId','crmEventId'].includes(k))||p.getAll('crmClientId').length!==1||p.getAll('crmEventId').length>1)throw new Error('Tautan sinkron CRM tidak valid. Buka kembali dari CRM.');
 const clientId=p.get('crmClientId'),raw=p.get('crmEventId');
 if(!/^[A-Za-z0-9_-]{1,80}$/.test(clientId||'')||raw!==null&&(!/^[1-9]\d*$/.test(raw)||!Number.isSafeInteger(Number(raw))))throw new Error('Tautan sinkron CRM tidak valid. Buka kembali dari CRM.');
 const query=new URLSearchParams({crmClientId:clientId});if(raw!==null)query.set('crmEventId',raw);
 return{clientId,eventId:raw===null?null:Number(raw),search:'?'+query.toString()};
}
module.exports={parseCrmHandoff};
