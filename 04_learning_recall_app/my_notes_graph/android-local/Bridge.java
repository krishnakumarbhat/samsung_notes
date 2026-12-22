package com.recall.study;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import java.io.*;
import java.net.*;
import java.security.KeyStore;
import java.security.cert.CertificateFactory;
import java.util.*;
import java.util.concurrent.*;
import javax.net.ssl.*;

/**
 * Forward the WebView's single loopback origin to this laptop over a pinned TLS
 * socket. Tries, in order: the last address that worked, USB (adb reverse),
 * the Tailscale address, the installation-time LAN address, then DNS names.
 * Try the numeric tailnet address before LAN discovery can consume the dial budget.
 * With no network it fails in well under a second, which lets the service worker
 * serve the cached bank and never makes offline startup wait on dead sockets.
 */
final class Bridge {
    static final String ORIGIN = "http://127.0.0.1:18787";
    private static final int PORT = 18789;
    private static final int USB_TIMEOUT = 400;
    private static final int REMOTE_TIMEOUT = 1500;
    private static final long DIAL_BUDGET = 3500;   // total ms before giving up on one request
    private static final long COOLDOWN = 3000;      // ms to fail fast after a full miss
    private static volatile Bridge instance;
    private final Context app;
    private final SSLSocketFactory tls;
    private final List<String> fallbacks;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final Semaphore slots = new Semaphore(32);
    private final ServerSocket listener;
    private volatile String lastGood;
    private volatile long coolingUntil;

    static synchronized Bridge open(Context ctx) throws Exception {
        if (instance == null) instance = new Bridge(ctx);
        return instance;
    }

    private Bridge(Context ctx) throws Exception {
        app = ctx.getApplicationContext();
        KeyStore keys = KeyStore.getInstance(KeyStore.getDefaultType()); keys.load(null,null);
        try (InputStream in=ctx.getAssets().open("host.crt")) {
            keys.setCertificateEntry("laptop", CertificateFactory.getInstance("X.509").generateCertificate(in));
        }
        TrustManagerFactory tm = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()); tm.init(keys);
        SSLContext ssl = SSLContext.getInstance("TLS"); ssl.init(null,tm.getTrustManagers(),null); tls=ssl.getSocketFactory();
        List<String> targets = new ArrayList<>();
        String magicDns = null;
        try (BufferedReader r = new BufferedReader(new InputStreamReader(ctx.getAssets().open("tailnet.txt"), "UTF-8"))) {
            addTarget(targets, r.readLine());   // tailnet IPv4
            magicDns = r.readLine();
        } catch (IOException noTailnet) { /* old APK without the asset */ }
        addTarget(targets, readLine(ctx, "wifi.txt"));
        addTarget(targets, magicDns);
        addTarget(targets, readLine(ctx, "name.txt"));
        fallbacks = Collections.unmodifiableList(targets);
        listener=new ServerSocket(18787,32,InetAddress.getByName("127.0.0.1"));
        pool.execute(() -> { while (!listener.isClosed()) { try {
            Socket local=listener.accept(); if (!slots.tryAcquire()) {local.close();continue;}
            pool.execute(() -> forward(local));
        } catch(IOException err){break;} } });
    }

    private static void addTarget(List<String> into, String address) {
        if (address == null) return;
        String trimmed = address.trim();
        if (trimmed.isEmpty() || into.contains(trimmed)) return;
        into.add(trimmed);
    }

    private static String readLine(Context ctx, String asset) {
        try (BufferedReader r=new BufferedReader(new InputStreamReader(ctx.getAssets().open(asset),"UTF-8"))) {
            return r.readLine();
        } catch (IOException missing) { return null; }
    }

    /** True when Android reports an active network; loopback/USB works even when false. */
    private boolean online() {
        try {
            ConnectivityManager cm=(ConnectivityManager)app.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm==null) return true;
            Network active=cm.getActiveNetwork();
            return active!=null;
        } catch (Throwable unknown) { return true; }
    }

    private SSLSocket connect(String addr,int timeout) throws IOException {
        Socket raw=new Socket(); try {
            raw.connect(new InetSocketAddress(addr,PORT),timeout);raw.setSoTimeout(3500);
            SSLSocket remote=(SSLSocket)tls.createSocket(raw,"localhost",PORT,true);
            remote.startHandshake(); remote.setSoTimeout(65000); return remote;
        } catch(IOException e){raw.close();throw e;}
    }

    private List<String> targets() {
        LinkedHashSet<String> order=new LinkedHashSet<>();
        String previous=lastGood;
        if (previous!=null && previous.matches("[0-9.]+")) order.add(previous);
        order.add("127.0.0.1");
        order.addAll(fallbacks);
        return new ArrayList<>(order);
    }

    /** Dial the first reachable upstream, or null when every target is down. */
    private SSLSocket dial() {
        boolean reachable=online();
        long deadline=System.currentTimeMillis()+DIAL_BUDGET;
        for (String target : targets()) {
            boolean usb="127.0.0.1".equals(target);
            if (!reachable && !usb) continue;   // no network: USB is the only useful path
            long left=deadline-System.currentTimeMillis();
            if (left<300) break;
            int timeout=usb?USB_TIMEOUT:(int)Math.min(REMOTE_TIMEOUT,left);
            try { SSLSocket ok=connect(target,timeout); lastGood=target; return ok; }
            catch (IOException miss) { /* try the next address */ }
        }
        String guest=findOnOwnHotspot(deadline);
        if (guest!=null) try { SSLSocket ok=connect(guest,REMOTE_TIMEOUT); lastGood=guest; return ok; }
            catch (IOException notLaptop) { /* another device used the same port */ }
        return null;
    }

    /**
     * When this phone is the hotspot, the laptop gets a new address each time. Look for
     * the open port among this hotspot's own guests only, never on somebody else's Wi-Fi.
     */
    private String findOnOwnHotspot(long deadline) {
        try {
            ConnectivityManager cm=(ConnectivityManager)app.getSystemService(Context.CONNECTIVITY_SERVICE);
            Set<String> joined=new HashSet<>();
            for (Network n : cm.getAllNetworks()) {
                android.net.LinkProperties link=cm.getLinkProperties(n);
                if (link!=null && link.getInterfaceName()!=null) joined.add(link.getInterfaceName());
            }
            for (NetworkInterface nic : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                String name=nic.getName();
                if (!nic.isUp() || joined.contains(name) || !name.matches("(ap|swlan|softap|wlan)[0-9]*.*")) continue;
                for (InterfaceAddress a : nic.getInterfaceAddresses()) {
                    if (!(a.getAddress() instanceof Inet4Address) || !a.getAddress().isSiteLocalAddress()
                        || a.getNetworkPrefixLength()<24) continue;
                    String own=a.getAddress().getHostAddress();
                    String found=sweep(own.substring(0,own.lastIndexOf('.')+1),own,deadline);
                    if (found!=null) return found;
                }
            }
        } catch (Exception unavailable) { /* treat as not found */ }
        return null;
    }

    private String sweep(String prefix,String own,long deadline) throws Exception {
        ExecutorService probes=Executors.newFixedThreadPool(64);
        try {
            CompletionService<String> done=new ExecutorCompletionService<>(probes);
            for (int host=1;host<255;host++) {
                String address=prefix+host;
                done.submit(() -> {
                    if (address.equals(own)) return null;
                    try (Socket probe=new Socket()) { probe.connect(new InetSocketAddress(address,PORT),350); return address; }
                    catch (IOException closed) { return null; }
                });
            }
            for (int i=0;i<254;i++) {
                Future<String> next=done.poll(Math.max(1,deadline+1000-System.currentTimeMillis()),TimeUnit.MILLISECONDS);
                if (next==null) return null;
                if (next.get()!=null) return next.get();
            }
            return null;
        } finally { probes.shutdownNow(); }
    }

    /** One quick check for the background job. */
    boolean reachable() {
        try(SSLSocket s=dial()) { return s!=null; } catch(IOException closed) { return true; }
    }

    String usbPairingCode() {
        // Only a pinned, USB-forwarded laptop can supply the initial credential.
        try(SSLSocket s=connect("127.0.0.1",500)) {
            s.getOutputStream().write("GET /api/network/info HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n".getBytes("US-ASCII"));
            s.setSoTimeout(3500); ByteArrayOutputStream buf=new ByteArrayOutputStream();byte[] part=new byte[4096];int n;
            while((n=s.getInputStream().read(part))!=-1 && buf.size()<32768) buf.write(part,0,n);
            String wire=buf.toString("UTF-8");int cut=wire.indexOf("\r\n\r\n");
            if(cut>0 && wire.startsWith("HTTP/1.1 200")) return new org.json.JSONObject(wire.substring(cut+4)).optString("pairing_code","");
        } catch(Exception ignored){} return "";
    }

    private static void copy(InputStream from,OutputStream to) throws IOException {
        byte[] part=new byte[16384];int n;while((n=from.read(part))!=-1){to.write(part,0,n);to.flush();}
    }

    private void forward(Socket client) {
        try(Socket local=client) {
            if (System.currentTimeMillis()<coolingUntil) return;   // serve cache instead of stalling
            SSLSocket upstream=dial();
            if (upstream==null) { coolingUntil=System.currentTimeMillis()+COOLDOWN; return; }
            try(final SSLSocket remote=upstream){
                pool.execute(() -> {try {copy(local.getInputStream(),remote.getOutputStream()); remote.shutdownOutput();}catch(IOException ignored){}});
                copy(remote.getInputStream(),local.getOutputStream());
            }
        }catch(IOException ignored){}finally{slots.release();}
    }
}
