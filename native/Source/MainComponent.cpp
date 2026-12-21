#include "MainComponent.h"

#include <cstring>
#include <iostream>

namespace
{
juce::var obj (std::initializer_list<std::pair<const char*, juce::var>> props)
{
    auto* o = new juce::DynamicObject();
    for (auto& [k, v] : props) o->setProperty (k, v);
    return juce::var (o);
}

juce::var toArray (const juce::StringArray& a)
{
    juce::Array<juce::var> out;
    for (auto& s : a) out.add (s);
    return out;
}

juce::String base64 (const float* data, int n)
{
    return juce::Base64::toBase64 (data, (size_t) n * sizeof (float));
}

const char* mimeOf (const juce::String& path)
{
    const auto ext = path.fromLastOccurrenceOf (".", false, false).toLowerCase();
    if (ext == "html") return "text/html";
    if (ext == "js" || ext == "mjs") return "text/javascript";
    if (ext == "css") return "text/css";
    if (ext == "wasm") return "application/wasm";
    if (ext == "json") return "application/json";
    if (ext == "svg") return "image/svg+xml";
    if (ext == "png") return "image/png";
    if (ext == "woff2") return "font/woff2";
    return "application/octet-stream";
}

/** The built web app: in the macOS bundle, next to the executable elsewhere, or the sources' dist folder. */
juce::File webRoot()
{
    const auto app = juce::File::getSpecialLocation (juce::File::currentApplicationFile);
    for (auto dir : { app.getChildFile ("Contents/Resources/web"),
                      juce::File::getSpecialLocation (juce::File::currentExecutableFile).getSiblingFile ("web") })
        if (dir.isDirectory()) return dir;
    return juce::File (GT_DIST_DIR);
}

/** GT_LOG_FILE: the page's console also goes to this file (a Windows app has no console). */
void logLine (const juce::String& line)
{
    std::cerr << line << std::endl;
    static const auto path = juce::SystemStats::getEnvironmentVariable ("GT_LOG_FILE", {});
    if (path.isNotEmpty()) juce::File (path).appendText (line + "\n", false, false, "\n");
}
}

std::optional<juce::WebBrowserComponent::Resource> MainComponent::resource (const juce::String& url)
{
    auto path = url.upToFirstOccurrenceOf ("?", false, false).upToFirstOccurrenceOf ("#", false, false);
    if (path.isEmpty() || path == "/") path = "/index.html";
    const auto file = webRoot().getChildFile (path.substring (1));
    if (! file.existsAsFile() || ! file.isAChildOf (webRoot())) return std::nullopt;
    juce::MemoryBlock data;
    file.loadFileAsData (data);
    std::vector<std::byte> bytes (data.getSize());
    std::memcpy (bytes.data(), data.getData(), data.getSize());
    return juce::WebBrowserComponent::Resource { std::move (bytes), mimeOf (path) };
}

juce::WebBrowserComponent::Options MainComponent::options()
{
    using Completion = juce::WebBrowserComponent::NativeFunctionCompletion;
    using Args = const juce::Array<juce::var>&;
    auto arg = [] (Args a, int i) { return i < a.size() ? a[i] : juce::var(); };

    // On Windows JUCE would take the old Internet Explorer control; WebView2 keeps its data in the user's profile.
    const auto dataDir = juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory).getChildFile ("GuitarTutor");
    return juce::WebBrowserComponent::Options {}
        .withBackend (juce::WebBrowserComponent::Options::Backend::webview2)
        .withWinWebView2Options (juce::WebBrowserComponent::Options::WinWebView2 {}.withUserDataFolder (dataDir))
        .withNativeIntegrationEnabled()
        .withResourceProvider ([this] (const juce::String& url) { return resource (url); })
        .withKeepPageLoadedWhenBrowserIsHidden()
        .withNativeFunction ("audioDevices", [this] (Args, Completion done)
        {
            const auto d = engine.devices();
            done (obj ({ { "inputs", toArray (d.inputs) }, { "outputs", toArray (d.outputs) }, { "input", d.input }, { "output", d.output } }));
        })
        .withNativeFunction ("audioOpen", [this, arg] (Args a, Completion done)
        {
            const auto o = arg (a, 0);
            AudioEngine::Config c;
            c.type = o["type"].toString();
            c.input = o["input"].toString();
            c.output = o["output"].toString();
            c.sampleRate = (double) o.getProperty ("sampleRate", 48000.0);
            c.bufferSize = (int) o.getProperty ("bufferSize", 128);
            c.channel = (int) o.getProperty ("channel", -1);
            c.outChannel = (int) o.getProperty ("outChannel", -1);
            const auto err = engine.open (c);
            done (obj ({ { "ok", err.isEmpty() }, { "error", err }, { "sampleRate", engine.sampleRate() }, { "name", engine.deviceName() },
                         { "inLatency", engine.inputLatency() }, { "outLatency", engine.outputLatency() }, { "now", engine.now() } }));
        })
        .withNativeFunction ("audioSetup", [this] (Args, Completion done)
        {
            const auto s = engine.setup();
            juce::Array<juce::var> rates, sizes;
            for (auto r : s.sampleRates) rates.add (r);
            for (auto b : s.bufferSizes) sizes.add (b);
            done (obj ({ { "types", toArray (s.types) }, { "type", s.type }, { "inputs", toArray (s.inputs) }, { "outputs", toArray (s.outputs) },
                         { "input", s.input }, { "output", s.output }, { "inputChannels", toArray (s.inputChannels) }, { "channel", s.channel },
                         { "outputChannels", toArray (s.outputChannels) }, { "outChannel", s.outChannel },
                         { "sampleRates", rates }, { "bufferSizes", sizes }, { "sampleRate", s.sampleRate }, { "bufferSize", s.bufferSize },
                         { "hasControlPanel", s.hasControlPanel }, { "separate", s.separate }, { "cpu", s.cpu }, { "xruns", s.xruns }, { "inLatency", engine.inputLatency() }, { "outLatency", engine.outputLatency() },
                         { "open", engine.isOpen() } }));
        })
        .withNativeFunction ("audioPanel", [this] (Args, Completion done)
        {
            done (engine.showControlPanel());
        })
        .withNativeFunction ("audioClose", [this] (Args, Completion done)
        {
            engine.close();
            done ({});
        })
        .withNativeFunction ("audioClock", [this] (Args, Completion done)
        {
            done (obj ({ { "now", engine.now() }, { "sampleRate", engine.sampleRate() },
                         { "inLatency", engine.inputLatency() }, { "outLatency", engine.outputLatency() } }));
        })
        .withNativeFunction ("audioInput", [this, arg] (Args a, Completion done)
        {
            const auto o = arg (a, 0);
            if (o.hasProperty ("mode")) engine.setChannelMode (o["mode"].isString() ? -1 : (int) o["mode"]);
            if (o.hasProperty ("gain")) engine.setInputGain ((float) (double) o["gain"]);
            if (o.hasProperty ("gate")) engine.setGate ((bool) o["gate"], (float) (double) o.getProperty ("gateMarginDb", 10.0));
            done ({});
        })
        .withNativeFunction ("monitorSet", [this, arg] (Args a, Completion done)
        {
            const auto o = arg (a, 0);
            AudioEngine::Monitor m;
            m.enabled = (bool) o["enabled"];
            m.inDb = (float) (double) o["inDb"];
            m.volDb = (float) (double) o["volDb"];
            m.dist = (bool) o["dist"];
            const auto type = o["distType"].toString();
            m.distType = type == "od" ? 0 : type == "dist" ? 1 : 2;
            m.drive = (float) (double) o["drive"];
            m.tone = (float) (double) o["tone"];
            m.levelDb = (float) (double) o["levelDb"];
            m.cab = (bool) o["cab"];
            engine.setMonitor (m);
            done ({});
        })
        .withNativeFunction ("ampLoad", [this, arg] (Args a, Completion done)
        {
            const auto r = engine.loadAmp (arg (a, 0).toString());
            done (obj ({ { "ok", r.ok }, { "loudness", r.loudness }, { "trimDb", r.trimDb }, { "expectedRate", r.expectedRate }, { "error", r.error } }));
        })
        .withNativeFunction ("tones", [this, arg] (Args a, Completion done)
        {
            std::vector<AudioEngine::Tone> tones;
            if (auto* list = arg (a, 0).getArray())
                for (auto& v : *list)
                {
                    AudioEngine::Tone t;
                    t.at = (double) v["at"];
                    t.freq = (float) (double) v.getProperty ("freq", 1000.0);
                    t.freqEnd = (float) (double) v.getProperty ("freqEnd", 0.0);
                    t.sweep = (float) (double) v.getProperty ("sweep", 0.0);
                    t.attack = (float) (double) v.getProperty ("attack", 0.001);
                    t.decay = (float) (double) v.getProperty ("decay", 0.05);
                    t.stop = (float) (double) v.getProperty ("stop", 0.06);
                    t.peak = (float) (double) v.getProperty ("peak", 0.5);
                    t.wave = v.getProperty ("wave", "sine").toString() == "triangle" ? 1 : 0;
                    tones.push_back (t);
                }
            engine.addTones (tones);
            done ({});
        })
        // Links to other sites open in the person's browser, not in the app's window.
        .withNativeFunction ("openUrl", [arg] (Args a, Completion done)
        {
            const auto url = arg (a, 0).toString();
            done (url.startsWithIgnoreCase ("https://") && juce::URL (url).launchInDefaultBrowser());
        })
        .withNativeFunction ("appInfo", [] (Args, Completion done)
        {
            done (obj ({ { "version", juce::String (JUCE_APPLICATION_VERSION_STRING) }, { "commit", juce::String (GT_COMMIT) },
                         { "juce", juce::SystemStats::getJUCEVersion().fromLastOccurrenceOf ("v", false, false) },
                         { "os", juce::SystemStats::getOperatingSystemName() } }));
        })
        .withNativeFunction ("devScript", [] (Args, Completion done)
        {
            const auto path = juce::SystemStats::getEnvironmentVariable ("GT_DEV_SCRIPT", {});
            done (path.isNotEmpty() ? juce::File (path).loadFileAsString() : juce::String());
        })
        .withNativeFunction ("log", [arg] (Args a, Completion done)
        {
            logLine ("[page " + arg (a, 0).toString() + "] " + arg (a, 1).toString());
            done ({});
        })
        // A web view cannot download a file the page made: the page asks where to save it, then sends it in parts.
        .withNativeFunction ("saveAs", [this, arg] (Args a, Completion done)
        {
            const auto name = juce::File::createLegalFileName (arg (a, 0).toString());
            const auto start = juce::File::getSpecialLocation (juce::File::userHomeDirectory).getChildFile ("Downloads").getChildFile (name);
            chooser = std::make_unique<juce::FileChooser> ("Сохранить", start, "*." + start.getFileExtension().trimCharactersAtStart ("."));
            chooser->launchAsync (juce::FileBrowserComponent::saveMode | juce::FileBrowserComponent::canSelectFiles
                                      | juce::FileBrowserComponent::warnAboutOverwriting,
                                  [this, done] (const juce::FileChooser& fc)
                                  {
                                      const auto f = fc.getResult();
                                      saveTarget = f;
                                      if (f != juce::File()) f.replaceWithData (nullptr, 0);
                                      done (obj ({ { "path", f == juce::File() ? juce::String() : f.getFullPathName() } }));
                                  });
        })
        .withNativeFunction ("saveChunk", [this, arg] (Args a, Completion done)
        {
            juce::MemoryOutputStream bytes;
            const bool ok = saveTarget != juce::File() && juce::Base64::convertFromBase64 (bytes, arg (a, 0).toString())
                            && saveTarget.appendData (bytes.getData(), bytes.getDataSize());
            done (ok);
        })
        .withNativeFunction ("tonesCancel", [this] (Args, Completion done)
        {
            engine.cancelTones();
            done ({});
        });
}

MainComponent::MainComponent()
{
    browser = std::make_unique<juce::WebBrowserComponent> (options());
    addAndMakeVisible (*browser);
    const auto dev = juce::SystemStats::getEnvironmentVariable ("GT_WEB_URL", {});
    browser->goToURL ((dev.isNotEmpty() ? dev : juce::WebBrowserComponent::getResourceProviderRoot()) + "#wave");
    setSize (1400, 900);
    startTimer (15);
}

MainComponent::~MainComponent()
{
    stopTimer();
    engine.close();
}

void MainComponent::resized()
{
    browser->setBounds (getLocalBounds());
}

void MainComponent::timerCallback()
{
    blocks.clear();
    engine.takeBlocks (blocks);
    if (! blocks.empty())
    {
        juce::Array<juce::var> list;
        for (auto& b : blocks)
            list.add (obj ({ { "t", b.t }, { "dry", base64 (b.dry.data(), AudioEngine::blockSize) }, { "wet", base64 (b.wet.data(), AudioEngine::blockSize) } }));
        browser->emitEventIfBrowserIsVisible ("audio", obj ({ { "now", engine.now() }, { "blocks", list } }));
    }
    // After a dropout the sound can go on crackling until the device is reopened (seen with the input and the
    // output on two devices: each dropout shifts how the two line up). Reopen it, at most once in 10 s.
    if (ticks % 33 == 0 && engine.isOpen())
    {
        const int x = engine.xrunCount();
        const auto now = juce::Time::getMillisecondCounter();
        // A dropout within 10 s of the last reopening waits for them to pass.
        if (x > seenXruns && now - reopenedAt > 10000)
        {
            reopenedAt = now;
            engine.reopen();
            static const auto log = juce::File::getSpecialLocation (juce::File::userHomeDirectory).getChildFile ("Library/Logs/GuitarTutor-audio.log");
            log.appendText (juce::Time::getCurrentTime().formatted ("%Y-%m-%d %H:%M:%S") + " dropout: device reopened\n");
            seenXruns = 0;
        }
        else if (x <= seenXruns) seenXruns = std::max (x, 0);
    }
    // Every 5 s, the sound thread's timing and the driver's dropouts to ~/Library/Logs/GuitarTutor-audio.log.
    if (ticks % 333 == 0 && engine.isOpen())
    {
        const auto t = engine.takeTiming();
        const auto s = engine.setup();
        static const auto log = juce::File::getSpecialLocation (juce::File::userHomeDirectory).getChildFile ("Library/Logs/GuitarTutor-audio.log");
        if (log.getSize() > 20 * 1024 * 1024) log.deleteFile();
        log.appendText (juce::Time::getCurrentTime().formatted ("%Y-%m-%d %H:%M:%S")
                        + juce::String::formatted (" buf %d rate %.0f budget %.2fms calls %lld n %lld-%lld %.0f/s | max %.3fms over80%% %d | maxgap %.2fms late %d | cpu %.0f%% xruns %d | ",
                                                   s.bufferSize, s.sampleRate, t.budgetMs, (long long) t.calls, (long long) (t.calls ? t.minN : 0), (long long) t.maxN, t.seconds > 0 ? t.samples / t.seconds : 0.0, t.maxMs, t.over, t.maxGapMs, t.late, s.cpu * 100, s.xruns)
                        + engine.deviceName() + " | " + engine.activeChannels() + "\n");
    }
    if (++ticks % 7 == 0 && engine.isOpen())
    {
        const auto r = engine.channelReport();
        juce::Array<juce::var> db;
        for (int c = 0; c < std::max (r.channels, 1); ++c) db.add (r.db[c]);
        browser->emitEventIfBrowserIsVisible ("channels", obj ({ { "sel", r.sel }, { "channels", r.channels }, { "db", db },
                                                                 { "floorDb", r.hasFloor ? juce::var (r.floorDb) : juce::var() },
                                                                 { "gateOpen", r.gateOpen }, { "now", engine.now() } }));
    }
}
