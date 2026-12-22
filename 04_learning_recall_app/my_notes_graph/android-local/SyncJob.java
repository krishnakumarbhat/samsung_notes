package com.recall.study;

import android.app.job.*;
import android.content.*;
import android.net.*;
import android.os.*;
import android.webkit.*;

/** Upload the saved outbox about once an hour, on any network, only when the laptop answers. */
public final class SyncJob extends JobService {
    private JobParameters current;
    private WebView page;
    private final Handler timer=new Handler(Looper.getMainLooper());
    static void schedule(Context context) {
        JobScheduler js=(JobScheduler)context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        JobInfo old=js.getPendingJob(8787);
        if(old==null || old.getNetworkType()!=JobInfo.NETWORK_TYPE_ANY) js.schedule(new JobInfo.Builder(8787,new ComponentName(context,SyncJob.class))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true).setPeriodic(60*60*1000L).build());
    }
    /** With no active network there is nothing to upload; the outbox is safe in IndexedDB. */
    private static boolean online(Context context) {
        try {
            ConnectivityManager cm=(ConnectivityManager)context.getSystemService(Context.CONNECTIVITY_SERVICE);
            return cm!=null && cm.getActiveNetwork()!=null;
        } catch(Throwable unknown){ return true; }
    }
    @Override public boolean onStartJob(JobParameters p){
        if(!online(this)) { jobFinished(p,false); return false; }
        current=p;timer.postDelayed(() -> finish(p),45000);
        new Thread(() -> {try {
            // Starting a page is the expensive part, so skip it when the laptop is away.
            boolean reachable=Bridge.open(getApplicationContext()).reachable();
            timer.post(() -> {if(reachable) startPage(p); else finish(p);});}
            catch(Exception unavailable){timer.post(() -> finish(p));}}).start();return true;
    }
    private void startPage(JobParameters p){
        if(current!=p)return;
        page=new WebView(this);page.getSettings().setJavaScriptEnabled(true);page.getSettings().setDomStorageEnabled(true);
        page.getSettings().setAllowFileAccess(false);page.getSettings().setAllowContentAccess(false);
        page.setWebViewClient(new WebViewClient(){
            @Override public boolean shouldOverrideUrlLoading(WebView w,String url){return !url.startsWith(Bridge.ORIGIN+"/");}
            @Override public void onPageFinished(WebView w,String url){
                if(current!=p || !url.startsWith(Bridge.ORIGIN+"/"))return;
                w.evaluateJavascript("if(typeof bank!=='undefined'){bank.backgroundSync().finally(()=>{window.recallJobDone=true})}else{window.recallJobDone=true}",null);
                check(p);
            }
        });page.loadUrl(Bridge.ORIGIN+"/?backgroundSync=1");
    }
    private void check(JobParameters p){
        if(current!=p)return;
        page.evaluateJavascript("window.recallJobDone===true",value->{if("true".equals(value))finish(p);else timer.postDelayed(()->check(p),500);});
    }
    private void clean(){current=null;timer.removeCallbacksAndMessages(null);if(page!=null){page.stopLoading();page.destroy();page=null;}}
    private void finish(JobParameters p){if(current!=p)return;clean();jobFinished(p,false);}
    @Override public boolean onStopJob(JobParameters p){boolean unfinished=current!=null;clean();return unfinished;}
}
