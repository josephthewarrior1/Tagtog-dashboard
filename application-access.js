(function(root,factory){
  'use strict';
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.TagtogApplicationAccess=api;
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  const codes=new Set(['PMS','CRM','EMS','EVENT_ADMIN']);
  const id=value=>{const result=Number(value);if(!Number.isSafeInteger(result)||result<=0)throw new TypeError('Invalid application identity');return result;};
  function visibleSystems(systems){if(!Array.isArray(systems))throw new TypeError('Invalid application list');return systems.filter(system=>codes.has(system.code));}
  function selectedSystems(systems,selectedIds){
    visibleSystems(systems);
    if(!Array.isArray(selectedIds))throw new TypeError('Invalid application selection');
    const allowed=new Set(visibleSystems(systems).filter(system=>system.status==='ENABLED').map(system=>id(system.systemId)));
    const selected=new Set(selectedIds.map(id));
    if([...selected].some(value=>!allowed.has(value)))throw new TypeError('An unavailable application cannot be changed');
    const seen=new Set();
    return systems.filter(system=>{
      const value=id(system.systemId);if(seen.has(value))throw new TypeError('Duplicate application identity');seen.add(value);
      return codes.has(system.code)&&system.status==='ENABLED'?selected.has(value):system.hasAccess===true;
    }).map(system=>id(system.systemId));
  }
  async function saveAccess(api,roleId,systems,selectedIds){
    if(typeof api!=='function')throw new TypeError('Invalid access client');
    const endpoint='/api/admin/roles/'+id(roleId)+'/systems';
    return api(endpoint,'PUT',{systemIds:selectedSystems(systems,selectedIds)});
  }
  return Object.freeze({visibleSystems,selectedSystems,saveAccess});
});
