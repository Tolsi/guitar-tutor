#include "AudioEngine.h"

#include "NAM/dsp.h"
#include "NAM/get_dsp.h"

#include <cmath>
#include <cstring>
#include <optional>

namespace
{
constexpr float targetDb = -24.0f;   // output level the amp models are matched to, on the test chord
float dbToGain (float db) { return std::pow (10.0f, db / 20.0f); }

/** Web Audio's biquads (the spec's formulas): lowpass and highpass take Q in dB, peaking a plain Q. */
template <typename B>
void setBiquad (B& f, const char* type, double sr, double freq, double q, double gainDb = 0)
{
    const double w0 = juce::MathConstants<double>::twoPi * freq / sr, c = std::cos (w0), s = std::sin (w0);
    double b0, b1, b2, a0, a1, a2;
    if (std::strcmp (type, "peaking") == 0)
    {
        const double A = std::pow (10.0, gainDb / 40.0), alpha = s / (2 * q);
        b0 = 1 + alpha * A; b1 = -2 * c; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * c; a2 = 1 - alpha / A;
    }
    else
    {
        const double alpha = s / (2 * std::pow (10.0, q / 20.0));
        const bool low = std::strcmp (type, "lowpass") == 0;
        b0 = low ? (1 - c) / 2 : (1 + c) / 2; b1 = low ? 1 - c : -(1 + c); b2 = b0;
        a0 = 1 + alpha; a1 = -2 * c; a2 = 1 - alpha;
    }
    f.b0 = b0 / a0; f.b1 = b1 / a0; f.b2 = b2 / a0; f.a1 = a1 / a0; f.a2 = a2 / a0;
}

/** The pedal's clipping curve, as in the web version. */
std::vector<float> shaperCurve (int type, float drive)
{
    const int n = 4096;
    std::vector<float> curve ((size_t) n);
    const double a = type == 0 ? 1 + drive * 40 : type == 1 ? 2 + drive * 200 : 5 + drive * 600;
    double peak = 0;
    for (int i = 0; i < n; ++i)
    {
        const double x = (double) i / (n - 1) * 2 - 1;
        double y;
        if (type == 0) y = std::tanh (a * x + 0.2) - std::tanh (0.2);
        else if (type == 1) { const double v = a * x; y = v / std::pow (1 + std::pow (std::abs (v), 2.5), 1 / 2.5); }
        else { const double v = a * x; y = v > 0 ? 1 - std::exp (-v) : -0.6 * (1 - std::exp (v * 1.6)); }
        curve[(size_t) i] = (float) y;
        peak = std::max (peak, std::abs (y));
    }
    for (auto& v : curve) v = (float) (v / (peak > 0 ? peak : 1));
    return curve;
}

/** Web Audio's WaveShaperNode lookup: linear between the curve's points, held at the ends. */
float shape (const std::vector<float>& curve, float x)
{
    const int n = (int) curve.size();
    const float v = (float) (n - 1) / 2 * (x + 1);
    if (v <= 0) return curve.front();
    if (v >= n - 1) return curve.back();
    const int k = (int) v;
    const float f = v - (float) k;
    return curve[(size_t) k] + f * (curve[(size_t) k + 1] - curve[(size_t) k]);
}
}

AudioEngine::AudioEngine()
{
    deviceManager.initialise (2, 2, nullptr, false);
    deviceManager.removeAudioCallback (this);
    deviceManager.closeAudioDevice();
    pending.reserve (256);
    active.reserve (256);
}

AudioEngine::~AudioEngine()
{
    close();
}

AudioEngine::DeviceList AudioEngine::devices()
{
    DeviceList d;
    if (auto* type = deviceManager.getCurrentDeviceTypeObject())
    {
        type->scanForDevices();
        d.inputs = type->getDeviceNames (true);
        d.outputs = type->getDeviceNames (false);
    }
    const auto setup = deviceManager.getAudioDeviceSetup();
    d.input = setup.inputDeviceName;
    d.output = setup.outputDeviceName;
    return d;
}

juce::String AudioEngine::open (const Config& c)
{
    deviceManager.removeAudioCallback (this);
    if (c.type.isNotEmpty() && c.type != deviceManager.getCurrentAudioDeviceType())
        for (auto* t : deviceManager.getAvailableDeviceTypes())
            if (t->getTypeName() == c.type) deviceManager.setCurrentAudioDeviceType (c.type, true);
    auto* type = deviceManager.getCurrentDeviceTypeObject();
    if (type == nullptr) return "Нет звуковой подсистемы";
    type->scanForDevices();
    auto setup = deviceManager.getAudioDeviceSetup();
    const auto ins = type->getDeviceNames (true), outs = type->getDeviceNames (false);
    setup.inputDeviceName = c.input.isNotEmpty() && ins.contains (c.input) ? c.input : ins[std::max (0, type->getDefaultDeviceIndex (true))];
    setup.outputDeviceName = c.output.isNotEmpty() && outs.contains (c.output) ? c.output : outs[std::max (0, type->getDefaultDeviceIndex (false))];
    // ASIO: one device for both, the one chosen as the input.
    if (! type->hasSeparateInputsAndOutputs()) setup.outputDeviceName = setup.inputDeviceName;
    // NAM models are trained at 48 kHz; a short buffer is the point of the native engine.
    setup.sampleRate = c.sampleRate > 0 ? c.sampleRate : 48000;
    setup.bufferSize = c.bufferSize > 0 ? c.bufferSize : 128;
    setup.useDefaultInputChannels = false;
    setup.inputChannels.clear();
    // One chosen input, or inputs 1 and 2 to pick the louder: interfaces often put the guitar on input 2.
    if (c.channel >= 0) setup.inputChannels.setBit (c.channel);
    else setup.inputChannels.setRange (0, 2, true);
    openChannel = c.channel;
    setChannelMode (c.channel >= 0 ? 0 : -1);
    setup.useDefaultOutputChannels = false;
    setup.outputChannels.clear();
    // Every output gets the same sound: 1 and 2, a chosen pair, or all of them (the driver drops the bits past its last).
    if (c.outChannel == -2) setup.outputChannels.setRange (0, 512, true);
    else setup.outputChannels.setRange (std::max (0, c.outChannel), 2, true);
    openOutChannel = c.outChannel;
    auto err = deviceManager.setAudioDeviceSetup (setup, true);
    if (err.isNotEmpty())
    {
        // Shared-mode drivers (WASAPI) open only at the device's own rate: fall back to the driver's choice.
        setup.sampleRate = 0;
        setup.bufferSize = 0;
        const auto again = deviceManager.setAudioDeviceSetup (setup, true);
        if (again.isNotEmpty()) return err;
        err = {};
    }
    if (deviceManager.getCurrentAudioDevice() == nullptr) return "Не удалось открыть звуковую карту";
    deviceManager.addAudioCallback (this);
    return {};
}

AudioEngine::Setup AudioEngine::setup()
{
    Setup s;
    for (auto* t : deviceManager.getAvailableDeviceTypes()) s.types.add (t->getTypeName());
    s.type = deviceManager.getCurrentAudioDeviceType();
    if (auto* type = deviceManager.getCurrentDeviceTypeObject())
    {
        s.inputs = type->getDeviceNames (true);
        s.separate = type->hasSeparateInputsAndOutputs();
        s.outputs = type->getDeviceNames (false);
    }
    const auto cur = deviceManager.getAudioDeviceSetup();
    s.input = cur.inputDeviceName;
    s.output = cur.outputDeviceName;
    s.channel = openChannel;
    s.outChannel = openOutChannel;
    if (auto* d = deviceManager.getCurrentAudioDevice())
    {
        s.inputChannels = d->getInputChannelNames();
        s.outputChannels = d->getOutputChannelNames();
        s.sampleRates = d->getAvailableSampleRates();
        s.bufferSizes = d->getAvailableBufferSizes();
        s.sampleRate = d->getCurrentSampleRate();
        s.bufferSize = d->getCurrentBufferSizeSamples();
        s.hasControlPanel = d->hasControlPanel();
        s.xruns = d->getXRunCount();
        s.cpu = deviceManager.getCpuUsage();
    }
    return s;
}

bool AudioEngine::showControlPanel()
{
    auto* d = deviceManager.getCurrentAudioDevice();
    if (d == nullptr || ! d->hasControlPanel()) return false;
    deviceManager.removeAudioCallback (this);
    const bool changed = d->showControlPanel();
    // The driver may have changed its buffer or rate: reopen as it now is.
    if (changed) deviceManager.restartLastAudioDevice();
    deviceManager.addAudioCallback (this);
    return changed;
}

void AudioEngine::close()
{
    deviceManager.removeAudioCallback (this);
    deviceManager.closeAudioDevice();
}

juce::String AudioEngine::deviceName() const
{
    const auto s = deviceManager.getAudioDeviceSetup();
    return s.inputDeviceName == s.outputDeviceName ? s.inputDeviceName : s.inputDeviceName + " → " + s.outputDeviceName;
}

double AudioEngine::inputLatency() const
{
    auto* d = deviceManager.getCurrentAudioDevice();
    return d ? (double) d->getInputLatencyInSamples() / sr.load() : 0;   // the driver's figure already counts the buffer (measured through a loopback)
}

double AudioEngine::outputLatency() const
{
    auto* d = deviceManager.getCurrentAudioDevice();
    return d ? (double) d->getOutputLatencyInSamples() / sr.load() : 0;   // the driver's figure already counts the buffer (measured through a loopback)
}

double AudioEngine::roundTripLatency() const { return inputLatency() + outputLatency(); }

void AudioEngine::audioDeviceAboutToStart (juce::AudioIODevice* d)
{
    sr = d->getCurrentSampleRate();
    maxBlock = std::max (d->getCurrentBufferSizeSamples(), 512);
    numInputs = d->getActiveInputChannels().countNumberOfSetBits();
    prepareChain();
    if (model) model->Reset (sr.load(), 4096);
}

void AudioEngine::audioDeviceStopped() {}

void AudioEngine::prepareChain()
{
    const double rate = sr.load();
    for (auto* v : { &sTrim, &sPedalWet, &sLevel, &sNorm, &sCabWet, &sGate, &sVol }) v->reset (rate, 0.05);
    sTrim.setCurrentAndTargetValue (dbToGain (ampTrimDb));
    sPedalWet.setCurrentAndTargetValue (distOn ? 1.0f : 0.0f);
    sLevel.setCurrentAndTargetValue (dbToGain (levelDb));
    sNorm.setCurrentAndTargetValue (dbToGain (normDb));
    sCabWet.setCurrentAndTargetValue (cabOn ? 1.0f : 0.0f);
    sGate.setCurrentAndTargetValue (monEnabled ? 1.0f : 0.0f);
    sVol.setCurrentAndTargetValue (dbToGain (volDb));
    setBiquad (tight, "highpass", rate, 160, 0.7);
    setBiquad (hump, "peaking", rate, 720, 0.8, 4);
    setBiquad (cabF[0], "highpass", rate, 85, 0.8);
    setBiquad (cabF[1], "peaking", rate, 120, 1.1, 3);
    setBiquad (cabF[2], "peaking", rate, 450, 1, -2.5);
    setBiquad (cabF[3], "peaking", rate, 2300, 1.3, 3.5);
    setBiquad (cabF[4], "lowpass", rate, 4800, 0.7);
    setBiquad (cabF[5], "lowpass", rate, 6200, 1);
    toneFreqBuilt = -1;
    updateFilters();
    oversampler = std::make_unique<juce::dsp::Oversampling<float>> (1, 2, juce::dsp::Oversampling<float>::filterHalfBandPolyphaseIIR, true, false);
    oversampler->initProcessing ((size_t) maxBlock);
    limiter.setThreshold (-6);
    limiter.setRatio (20);
    limiter.setAttack (2);
    limiter.setRelease (100);
    limiter.prepare ({ rate, (juce::uint32) maxBlock, 1 });
    for (auto* b : { &bufA, &bufB, &bufC, &namIn, &namOut, &dryBuf, &wetBuf, &outBuf }) b->assign ((size_t) maxBlock, 0.0f);
}

void AudioEngine::updateFilters()
{
    const float f = 900.0f * std::pow (10.0f, toneAmt.load() * 1.1f);
    if (std::abs (f - toneFreqBuilt) > 0.5f)
    {
        setBiquad (toneLp, "lowpass", sr.load(), f, 0.6);
        toneFreqBuilt = f;
    }
    if (shaperBuilt != shaperVersion.load())
    {
        shaperBuilt = shaperVersion.load();
        curve = shaperCurve (distType, drive);
    }
}

void AudioEngine::setMonitor (const Monitor& m)
{
    monEnabled = m.enabled;
    ampTrimDb = m.inDb;
    volDb = m.volDb;
    distOn = m.dist;
    const bool typeChanged = distType.exchange (m.distType) != m.distType;
    const bool driveChanged = std::abs (drive.exchange (m.drive) - m.drive) > 1e-6f;
    if (typeChanged || driveChanged) ++shaperVersion;
    toneAmt = m.tone;
    levelDb = m.levelDb;
    cabOn = m.cab;
}

AudioEngine::AmpResult AudioEngine::loadAmp (const juce::String& json)
{
    AmpResult r;
    std::unique_ptr<nam::DSP> next;
    if (json.isNotEmpty())
    {
        try
        {
            next = nam::get_dsp (nlohmann::json::parse (json.toStdString()));
        }
        catch (const std::exception& e)
        {
            r.error = e.what();
            return r;
        }
        if (! next) { r.error = "неподдерживаемая модель"; return r; }
        r.expectedRate = next->GetExpectedSampleRate();
        // The level of a fixed strummed chord through the model, as the web version measures it.
        const double rate = 48000;
        next->Reset (rate, 128);
        std::vector<float> in (128), out (128);
        const int n = (int) (rate * 0.5), skip = (int) (rate * 0.05);
        double ss = 0;
        long cnt = 0;
        auto saw = [] (double x) { return 2 * (x - std::floor (x)) - 1; };
        for (int i = 0; i < n; i += 128)
        {
            for (int j = 0; j < 128; ++j)
            {
                const double t = (i + j) / rate;
                in[(size_t) j] = (float) (0.15 * std::exp (-t * 4) * (saw (110 * t) + 0.7 * saw (164.8 * t) + 0.5 * saw (220 * t)));
            }
            float* ip = in.data();
            float* op = out.data();
            next->process (&ip, &op, 128);
            if (i >= skip) for (float v : out) { ss += (double) v * v; ++cnt; }
        }
        r.loudness = cnt && ss > 0 ? 10 * std::log10 (ss / (double) cnt) : 0;
        r.trimDb = cnt && ss > 0 ? juce::jlimit (-24.0, 30.0, targetDb - r.loudness) : 0;
        next->Reset (sr.load(), 4096);
    }
    r.ok = true;
    normDb = (float) r.trimDb;
    {
        const juce::SpinLock::ScopedLockType l (modelLock);
        std::swap (model, next);
    }
    return r;   // the old model goes with `next`, here, not on the audio thread
}

void AudioEngine::addTones (const std::vector<Tone>& tones)
{
    const juce::SpinLock::ScopedLockType l (toneLock);
    const int gen = toneGen.load();
    for (auto& t : tones) pending.emplace_back (t, gen);
}

void AudioEngine::cancelTones()
{
    const juce::SpinLock::ScopedLockType l (toneLock);
    pending.clear();
    ++toneGen;
}

void AudioEngine::takeBlocks (std::vector<Block>& out)
{
    const auto scope = fifo.read (fifo.getNumReady());
    for (int i = 0; i < scope.blockSize1; ++i) out.push_back (ring[(size_t) (scope.startIndex1 + i)]);
    for (int i = 0; i < scope.blockSize2; ++i) out.push_back (ring[(size_t) (scope.startIndex2 + i)]);
}

AudioEngine::ChannelReport AudioEngine::channelReport() const
{
    ChannelReport r;
    r.sel = repSel;
    r.channels = repChannels;
    r.db[0] = repDb0;
    r.db[1] = repDb1;
    r.floorDb = repFloor;
    r.hasFloor = repHasFloor;
    r.gateOpen = repGate;
    return r;
}

/** Picks a channel, applies the input gain and the noise gate: the web version's capture worklet. */
void AudioEngine::capture (const float* const* inputs, int numIn, float* ch, int n)
{
    const double rate = sr.load();
    const int chans = std::min (2, numIn);
    // Slow per-channel power (≈0.3 s) for the automatic choice.
    const float a = 1 - std::exp (-(float) n / (float) (rate * 0.3));
    for (int c = 0; c < chans; ++c)
    {
        double s2 = 0;
        if (inputs[c]) for (int i = 0; i < n; ++i) s2 += inputs[c][i] * inputs[c][i];
        power[c] += a * ((float) (s2 / n) - power[c]);
    }
    const int mode = channelMode;
    if (mode < 0)
    {
        const int other = 1 - sel;
        if (chans > 1 && power[other] > 4 * power[sel] + 1e-12f) sel = other;
        if (chans <= 1) sel = 0;
    }
    else sel = std::min (mode, std::max (chans - 1, 0));
    const float* raw = chans > 0 ? inputs[sel] : nullptr;
    const float gain = inGain;
    for (int i = 0; i < n; ++i) ch[i] = raw ? raw[i] * gain : 0;

    // The noise floor: drops fast, rises 3 dB/s.
    if (raw)
    {
        double s2 = 0;
        for (int i = 0; i < n; ++i) s2 += raw[i] * raw[i];
        ms += 0.13f * ((float) (s2 / n) - ms);
        if (ms >= 1e-12f)
        {
            const float db = 10 * std::log10 (ms);
            if (std::isnan (floorDb) || db < floorDb) floorDb = db;
            else floorDb += std::min (db - floorDb, (float) (3.0 * n / rate));
        }
    }
    // The gate, on the gained signal; 4 dB hysteresis.
    if (! gateOn || std::isnan (floorDb)) { g = 1; open_ = true; }
    else
    {
        const float openDb = floorDb + 20 * std::log10 (std::max (gain, 1e-6f)) + gateMarginDb;
        const float thOpen = std::pow (10.0f, openDb / 10), thClose = std::pow (10.0f, (openDb - 4) / 10);
        const float aDet = 1 - std::exp (-1 / (float) (rate * 0.005));
        const float aAtt = 1 - std::exp (-1 / (float) (rate * 0.001));
        const float aRel = 1 - std::exp (-1 / (float) (rate * 0.08));
        const int holdN = (int) std::round (rate * 0.05);
        for (int i = 0; i < n; ++i)
        {
            const float x = ch[i];
            det += aDet * (x * x - det);
            if (det > thOpen) { open_ = true; hold = holdN; }
            else if (det < thClose) { if (hold > 0) --hold; else open_ = false; }
            g += open_ ? aAtt * (1 - g) : aRel * (0 - g);
            ch[i] = x * g;
        }
    }
    repSel = sel;
    repChannels = chans;
    repDb0 = power[0] > 0 ? 10 * std::log10 (power[0]) : -120.0f;
    repDb1 = power[1] > 0 ? 10 * std::log10 (power[1]) : -120.0f;
    repHasFloor = ! std::isnan (floorDb);
    repFloor = std::isnan (floorDb) ? 0.0f : floorDb;
    repGate = open_;
}

/** The effect chain on the clean guitar: wet is what is recorded, out what goes to the headphones. */
void AudioEngine::process (const float* dry, float* wet, float* out, int n)
{
    updateFilters();
    sTrim.setTargetValue (dbToGain (ampTrimDb));
    sPedalWet.setTargetValue (distOn ? 1.0f : 0.0f);
    sLevel.setTargetValue (dbToGain (levelDb));
    sNorm.setTargetValue (dbToGain (normDb));
    sCabWet.setTargetValue (cabOn ? 1.0f : 0.0f);
    sGate.setTargetValue (monEnabled ? 1.0f : 0.0f);
    sVol.setTargetValue (dbToGain (volDb));

    float* x = bufA.data();
    for (int i = 0; i < n; ++i) x[i] = dry[i] * sTrim.getNextValue();

    // Pedal: tighten the lows, clip (4× oversampled), tame the fizz; crossfaded against the clean signal.
    float* p = bufB.data();
    for (int i = 0; i < n; ++i) p[i] = hump.process (tight.process (x[i]));
    {
        float* chans[] = { p };
        juce::dsp::AudioBlock<float> block (chans, 1, (size_t) n);
        auto up = oversampler->processSamplesUp (block);
        float* u = up.getChannelPointer (0);
        for (size_t i = 0; i < up.getNumSamples(); ++i) u[i] = shape (curve, u[i]);
        oversampler->processSamplesDown (block);
    }
    for (int i = 0; i < n; ++i)
    {
        const float pedal = toneLp.process (p[i]) * sLevel.getNextValue();
        const float w = sPedalWet.getNextValue();
        x[i] = x[i] * (1 - w) + pedal * w;
    }

    // Amp.
    {
        const juce::SpinLock::ScopedTryLockType l (modelLock);
        if (l.isLocked() && model)
        {
            for (int off = 0; off < n; off += 4096)
            {
                const int m = std::min (4096, n - off);
                float* ip = x + off;
                float* op = bufC.data() + off;
                model->process (&ip, &op, m);
            }
            std::copy (bufC.begin(), bufC.begin() + n, x);
        }
    }

    // Level match, cabinet.
    for (int i = 0; i < n; ++i)
    {
        const float v = x[i] * sNorm.getNextValue();
        float c = v;
        for (auto& f : cabF) c = f.process (c);
        const float w = sCabWet.getNextValue();
        wet[i] = v * (1 - w) + c * w;
    }

    // Headphones: the switch, volume, then a safety limiter.
    for (int i = 0; i < n; ++i) out[i] = wet[i] * sGate.getNextValue() * sVol.getNextValue();
    float* chans[] = { out };
    juce::dsp::AudioBlock<float> block (chans, 1, (size_t) n);
    limiter.process (juce::dsp::ProcessContextReplacing<float> (block));
}

/** The metronome's clicks and notes, to the sample. */
void AudioEngine::renderTones (float* out, int n)
{
    const double rate = sr.load();
    const int64_t t0 = counter.load();
    {
        const juce::SpinLock::ScopedTryLockType l (toneLock);
        if (l.isLocked())
        {
            for (auto& [t, gen] : pending)
                if (active.size() < 256) active.push_back ({ t, (int64_t) std::llround (t.at * rate), 0.0, gen });
            pending.clear();
        }
    }
    const int gen = toneGen.load();
    for (auto it = active.begin(); it != active.end();)
    {
        auto& a = *it;
        const int64_t stop = a.start + (int64_t) (a.t.stop * rate);
        if (a.gen != gen || stop <= t0) { it = active.erase (it); continue; }
        for (int i = 0; i < n; ++i)
        {
            const int64_t s = t0 + i;
            if (s < a.start || s >= stop) continue;
            const double t = (double) (s - a.start) / rate;
            double env;
            if (t < a.t.attack) env = a.t.peak * t / a.t.attack;
            else env = a.t.peak * std::pow (0.001 / a.t.peak, std::min (1.0, (t - a.t.attack) / (a.t.decay - a.t.attack)));
            const double f = a.t.sweep > 0 && a.t.freqEnd > 0 ? a.t.freq * std::pow (a.t.freqEnd / a.t.freq, std::min (1.0, t / a.t.sweep)) : a.t.freq;
            a.phase += f / rate;
            a.phase -= std::floor (a.phase);
            const double w = a.t.wave == 1 ? 1 - 4 * std::abs (a.phase - 0.5) : std::sin (juce::MathConstants<double>::twoPi * a.phase);
            out[i] += (float) (env * w);
        }
        ++it;
    }
}

void AudioEngine::audioDeviceIOCallbackWithContext (const float* const* inputs, int numIn, float* const* outputs, int numOut,
                                                    int n, const juce::AudioIODeviceCallbackContext&)
{
    // Decaying filters and the amp would otherwise run into denormal numbers once the gate closes, which take
    // the CPU many times longer: at small buffers the sound then breaks up until the device is reopened.
    // GT_DENORMALS=1 leaves them be, to compare.
    const auto startTicks = juce::Time::getHighResolutionTicks();
    static const bool keepDenormals = juce::SystemStats::getEnvironmentVariable ("GT_DENORMALS", {}) == "1";
    std::optional<juce::ScopedNoDenormals> noDenormals;
    if (! keepDenormals) noDenormals.emplace();
    if ((size_t) n > dryBuf.size())
    {
        for (int o = 0; o < numOut; ++o) if (outputs[o]) juce::FloatVectorOperations::clear (outputs[o], n);
        counter += n;
        return;
    }
    float* dry = dryBuf.data();
    float* wet = wetBuf.data();
    float* out = outBuf.data();
    capture (inputs, numIn, dry, n);
    process (dry, wet, out, n);
    renderTones (out, n);
    // GT_MUTE=1: nothing to the speakers (automated runs next to a live microphone).
    static const bool muted = juce::SystemStats::getEnvironmentVariable ("GT_MUTE", {}) == "1";
    for (int o = 0; o < numOut; ++o)
        if (outputs[o])
        {
            if (muted) juce::FloatVectorOperations::clear (outputs[o], n);
            else juce::FloatVectorOperations::copy (outputs[o], out, n);
        }

    // Blocks for the interface, stamped with the audio clock at their first sample.
    const int64_t t0 = counter.load();
    for (int i = 0; i < n; ++i)
    {
        if (buildN == 0) building.t = (double) (t0 + i) / sr.load();
        building.dry[(size_t) buildN] = dry[i];
        building.wet[(size_t) buildN] = wet[i];
        if (++buildN == blockSize)
        {
            buildN = 0;
            const auto scope = fifo.write (1);
            if (scope.blockSize1 > 0) ring[(size_t) scope.startIndex1] = building;
        }
    }
    counter += n;

    // Timing for the dropout log: how long this buffer took, and how long since the one before.
    const double budget = 1000.0 * n / sr.load();
    const auto endTicks = juce::Time::getHighResolutionTicks();
    const double took = 1000.0 * juce::Time::highResolutionTicksToSeconds (endTicks - startTicks);
    const auto prev = tLastStart.exchange (startTicks);
    const double gap = prev ? 1000.0 * juce::Time::highResolutionTicksToSeconds (startTicks - prev) : 0.0;
    if (took > tMax.load()) tMax = took;
    if (gap > tMaxGap.load()) tMaxGap = gap;
    if (took > 0.8 * budget) ++tOver;
    if (gap > 1.5 * budget) ++tLate;
    tBudget = budget;
    ++tCalls;
    tSamples += n;
    if (n < tMinN.load()) tMinN = n;
    if (n > tMaxN.load()) tMaxN = n;
}

int AudioEngine::xrunCount() const
{
    auto* d = deviceManager.getCurrentAudioDevice();
    return d ? d->getXRunCount() : -1;
}

juce::String AudioEngine::activeChannels() const
{
    auto* d = deviceManager.getCurrentAudioDevice();
    if (! d) return {};
    const auto list = [] (const juce::BigInteger& b)
    {
        juce::StringArray s;
        for (int i = b.findNextSetBit (0); i >= 0; i = b.findNextSetBit (i + 1)) s.add (juce::String (i + 1));
        return s.size() > 6 ? s[0] + ".." + s[s.size() - 1] + " (" + juce::String (s.size()) + ")" : s.joinIntoString (",");
    };
    return "in " + list (d->getActiveInputChannels()) + " out " + list (d->getActiveOutputChannels());
}

void AudioEngine::reopen()
{
    deviceManager.closeAudioDevice();
    deviceManager.restartLastAudioDevice();
}

AudioEngine::Timing AudioEngine::takeTiming()
{
    Timing t;
    t.maxMs = tMax.exchange (0);
    t.maxGapMs = tMaxGap.exchange (0);
    t.budgetMs = tBudget.load();
    t.over = tOver.exchange (0);
    t.late = tLate.exchange (0);
    t.calls = tCalls.exchange (0);
    t.samples = tSamples.exchange (0);
    t.minN = tMinN.exchange (1 << 30);
    t.maxN = tMaxN.exchange (0);
    const auto now = juce::Time::getHighResolutionTicks();
    const auto since = tSince.exchange (now);
    t.seconds = since ? juce::Time::highResolutionTicksToSeconds (now - since) : 0;
    return t;
}
