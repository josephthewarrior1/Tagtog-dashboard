'use strict';
const {createPortalServer} = require('../server.cjs');

// Disposable IAM and application responses. No outbound connections or real credentials.
function staffRoleFixture(portalOrigin) {
  const appCodes = ['PMS','CRM','EMS'];
  const roles = appCodes.map((app,i) => ({id:i+2,code:'TAGTOG_APP_'+app,status:'ACTIVE'}));
  const plan = {applications:appCodes,active:true,status:'ACTIVE'};
  const company = {id:1,name:'Kantor Uji',code:'QA',status:'ACTIVE',package:plan};
  const staff = [
    {id:42,fullName:'Rani Pratama',email:'rani@example.invalid',status:'ACTIVE',company,roles:roles.slice(0,2)},
    {id:43,fullName:'Arif Saputra',email:'arif@example.invalid',status:'ACTIVE',company,roles:[],
      packageAccess:{mode:'FOLLOW_PACKAGE',applications:[],version:1}},
  ];
  const levels = {PMS:['USER','MANAGER','ADMIN'], CRM:['MANAGER','USER','ADMIN'], EMS:['WORKSPACE_READER','OFFICE_EVENT_READER','OFFICE_EVENT_EDITOR']};
  const state = {staff, calls:[], native:{42:{PMS:'MANAGER',CRM:'USER'},43:{PMS:'USER',CRM:'MANAGER',EMS:'OFFICE_EVENT_EDITOR'}}};
  const data = value => Response.json({data:value});
  async function mock(url, {method,headers,body}) {
    const {pathname:path,port} = new URL(url);
    const app = {'8182':'PMS','8186':'CRM','8189':'EMS'}[port];
    if (path === '/api/auth/login') return data({accessToken:'fake-test-token',refreshToken:'fake-refresh-token',expiresIn:3600});
    if (headers.Authorization !== 'Bearer fake-test-token') return new Response(null, {status:401});
    if (path === '/api/me') return data({id:1,fullName:'Admin QA',email:'qa@example.invalid',status:'ACTIVE',company:null,
      platformAdmin:true,roles:[{code:'SUPER_ADMIN',name:'Super Admin TAGTOG'}]});
    if (path === '/api/roles') return data(roles);
    if (path === '/api/companies') return data([company]);
    if (path === '/api/companies/1/package') return data(plan);
    if (path === '/api/users' && method === 'GET') return data(staff);
    const systems = path.match(/^\/api\/roles\/(\d+)\/systems$/);
    if (systems) return data([{code:['PMS','CRM','EVENT_ADMIN'][Number(systems[1])-2],status:'ENABLED',hasAccess:true}]);
    const value = body ? JSON.parse(body) : undefined;
    if (path === '/api/users' && method === 'POST') {
      const user = {id:42+staff.length,fullName:value.fullName,email:value.email,status:'ACTIVE',company,roles:[],
        packageAccess:{...value.packageAccess,version:1}};
      state.native[user.id] = {};
      staff.push(user);
      return data(user);
    }
    const target = path.match(/^\/api\/(?:users|tagtog\/admin\/links)\/(\d+)(?:\/(.+))?$/);
    if (!target) return data([]);
    const user = staff.find(row => row.id === Number(target[1]));
    if (!user) return new Response(null,{status:404});
    if (!target[2]) return data(user);
    state.calls.push({method,app,path,value});
    if (target[2] === 'roles') {
      user.roles = roles.filter(role => value.roleIds.includes(role.id));
      return data(user);
    }
    if (target[2] === 'package-access') {
      if (value.expectedVersion !== user.packageAccess.version || value.expectedCompanyId !== company.id) {
        return new Response(null,{status:409});
      }
      user.packageAccess = {mode:value.mode,applications:value.applications,version:value.expectedVersion+1};
      return data(user);
    }
    const subject = target[1];
    if (target[2] === 'staff-entitlements') return data({subject,companyId:1,
      applications:user.packageAccess ? user.packageAccess.mode === 'FOLLOW_PACKAGE' ? appCodes : user.packageAccess.applications
        : user.roles.map(role=>role.code.slice('TAGTOG_APP_'.length))});
    const current = state.native[subject];
    if (!app || state.offline === app) return new Response(null,{status:503});
    if (target[2] === 'provision' && method === 'POST') {
      if (state.review === app) return data({state:'review',candidateId:8,subject});
      current[app] ??= value.initialRole;
      return data({subject,active:true,approved:true,[app.toLowerCase()+'UserId']:8,roles:[current[app]]});
    }
    if (target[2] !== 'role') return new Response(null,{status:404});
    const version = () => 'revision-' + current[app];
    if (method === 'PUT') {
      if (value.version !== version() || state.stale === app) return new Response(null,{status:409});
      current[app] = value.role;
    }
    return data({subject:state.mismatch === app ? '9' : subject, role:current[app] || null,
      version:version(), state:current[app] ? 'ready':'missing',options:levels[app].map(code=>({code,label:code}))});
  }
  const server = createPortalServer({portalOrigin,companyId:1,fetch:mock,tagtogIamOnly:true,
    crmEnabled:true,emsEnabled:true,nativePermissionOwner:'application',packageAccessPolicy:true,
    nativeApplicationProfiles:appCodes.map(app=>({companyId:1,app:app.toLowerCase()}))});
  return {server,state};
}
module.exports = {staffRoleFixture};
