package com.recall.study;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.webkit.*;
import android.widget.TextView;
import android.widget.Toast;

/** Dedicated Recall storage. No debugging bridge, external pages, file access or backups. */
public final class Study extends Activity {
    private static final int BAR=Color.rgb(17,28,46), PAGE=Color.rgb(9,15,27);
    private static final String TAILSCALE="com.tailscale.ipn";
    private WebView web;
    public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(BAR);
        getWindow().setNavigationBarColor(BAR);
        getWindow().getDecorView().setBackgroundColor(PAGE);
        // Show the app immediately: the service worker can render the cached bank
        // with no network, so startup must never block on a pairing probe.
        new Thread(() -> {
            try {
                Bridge bridge=Bridge.open(getApplicationContext());
                runOnUiThread(this::showStudy);
                pairIfNeeded(bridge);
            } catch (Exception failure) {
                runOnUiThread(() -> {
                    if(isFinishing()||isDestroyed()) return;
                    TextView message=new TextView(this);
                    message.setText("Recall could not start its local connection. Close and reopen the app.");
                    setContentView(message);
                });
            }
        }).start();
    }
    private void showStudy() {
        if(isFinishing()||isDestroyed()) return;
        web=new WebView(this);web.getSettings().setJavaScriptEnabled(true);web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);web.getSettings().setAllowContentAccess(false);
        web.getSettings().setUserAgentString(web.getSettings().getUserAgentString()+" RecallApp/2");
        web.setBackgroundColor(PAGE);
        // Without a chrome client Android answers every confirm() with "no".
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient(){
            @Override public boolean shouldOverrideUrlLoading(WebView w,String url){
                if("recall://tailscale".equals(url)) openTailscale();
                return !url.startsWith(Bridge.ORIGIN+"/");
            }
            @Override public boolean onRenderProcessGone(WebView w,RenderProcessGoneDetail detail){
                // Android may kill the page to free memory; reopen it instead of crashing.
                if(w==web){web=null;w.destroy();showStudy();}
                return true;
            }
        });
        CookieManager.getInstance().setAcceptThirdPartyCookies(web,false);
        setContentView(web);
        SyncJob.schedule(this);
        web.loadUrl(Bridge.ORIGIN+"/");
    }
    /** Fetch the pairing credential only when no cookie exists yet (usually first USB install). */
    private void pairIfNeeded(Bridge bridge) {
        try {
            CookieManager jar=CookieManager.getInstance();
            String existing=jar.getCookie(Bridge.ORIGIN);
            if(existing!=null && existing.contains("recall_token=")) return;
            String code=bridge.usbPairingCode();
            if(code.matches("[a-z0-9]{12,64}")) runOnUiThread(() -> installCookie(jar,code));
        } catch(Exception ignored){}
    }
    private void installCookie(CookieManager jar,String code) {
        if(isFinishing()||isDestroyed()||web==null) return;
        jar.setCookie(Bridge.ORIGIN,"recall_token="+code+"; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax",ok->{jar.flush(); if(web!=null) web.reload();});
    }
    private void openTailscale() {
        Intent open=getPackageManager().getLaunchIntentForPackage(TAILSCALE);
        if(open!=null) startActivity(open);
        else Toast.makeText(this,"Tailscale is not installed",Toast.LENGTH_SHORT).show();
    }
    /** Back closes the top panel; with nothing open it leaves the app running. */
    @Override public void onBackPressed(){
        if(web==null){super.onBackPressed();return;}
        web.evaluateJavascript("typeof recallBack==='function'&&recallBack()",closed->{
            if(!"true".equals(closed)) moveTaskToBack(true);
        });
    }
    @Override protected void onDestroy(){
        if(web!=null){WebView old=web;web=null;setContentView(new TextView(this));old.destroy();}
        super.onDestroy();
    }
}
