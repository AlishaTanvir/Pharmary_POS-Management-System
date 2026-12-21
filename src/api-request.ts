import {Capacitor,CapacitorHttp} from '@capacitor/core';

const androidApiOrigin='https://pharmacy-pos.pharmacy-pos.workers.dev';

export function isAndroidApp(){
 return Capacitor.getPlatform()==='android';
}

type ApiRequestOptions={
 method:string;
 headers:Record<string,string>;
 body?:unknown;
 binary?:boolean;
};

export async function apiRequest(path:string,{method,headers,body,binary}:ApiRequestOptions){
 const url='/api'+path;
 if(!isAndroidApp())return fetch(url,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});

 // Native HTTP uses Android's cookie store for the server's HttpOnly session cookie.
 const response=await CapacitorHttp.request({
  url:androidApiOrigin+url,method,headers,data:body,
  responseType:binary?'arraybuffer':'json',
 });
 const contentType=new Headers(response.headers).get('content-type')??'';
 const responseHeaders={'Content-Type':contentType};
 const status=response.status;
 if([204,205,304].includes(status))return new Response(null,{status,headers:responseHeaders});

 const isJson=contentType.includes('application/json')||contentType.includes('+json');
 if(binary&&status>=200&&status<300&&!isJson){
  const bytes=Uint8Array.from(atob(response.data),character=>character.charCodeAt(0));
  return new Response(bytes,{status,headers:responseHeaders});
 }
 const data=isJson?JSON.stringify(response.data):String(response.data??'');
 return new Response(data,{status,headers:responseHeaders});
}
