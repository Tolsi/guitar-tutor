#pragma once

#include <juce_audio_devices/juce_audio_devices.h>
#include <juce_dsp/juce_dsp.h>

#include <array>
#include <atomic>
#include <memory>
#include <vector>

namespace nam { class DSP; }

/**
 * The sound of the app, the same chain as the web version's Web Audio graph but at the sound card's own
 * latency:
 *
 *   input → channel choice → input gain → noise gate                          = dry (recorded, analysed)
 *         → amp trim → distortion pedal → NAM amp → level match → cabinet     = wet (recorded, monitored)
 *         → headphone switch → volume → limiter → output, with the metronome's clicks added after it.
 *
 * Time is counted in samples since the device started, the same clock for the clicks and for the blocks of
 * dry and wet audio sent to the interface, so a recording lines up with the clicks exactly.
 */
class AudioEngine : private juce::AudioIODeviceCallback
{
public:
    AudioEngine();
    ~AudioEngine() override;

    struct DeviceList { juce::StringArray inputs, outputs; juce::String input, output; };
    DeviceList devices();

    /** What to open; empty names and zeros mean the driver's defaults. */
    struct Config
    {
        juce::String type, input, output;
        double sampleRate = 48000;
        int bufferSize = 128;
        int channel = -1;              // -1: the louder of inputs 1 and 2, else this input only
        int outChannel = -1;           // -1: outputs 1 and 2, -2: every output, else this output and the next
    };
    /** Opens the devices. Returns an error, or nothing. */
    juce::String open (const Config& c);

    /** Everything the audio settings dialog shows: drivers, devices, the open device's options. */
    struct Setup
    {
        juce::StringArray types, inputs, outputs, inputChannels, outputChannels;
        juce::String type, input, output;
        juce::Array<double> sampleRates;
        juce::Array<int> bufferSizes;
        double sampleRate = 0;
        int bufferSize = 0, channel = -1, outChannel = -1;
        bool hasControlPanel = false;
        bool separate = true;          // inputs and outputs are chosen apart (not so with ASIO)
        double cpu = 0;                // share of each buffer's time the processing takes, 0..1
        int xruns = -1;                // dropouts the driver counted since the device opened (-1: unknown)
    };
    Setup setup();
    /** Since the last call: the longest processing of a buffer and the longest wait between two, against the
     * buffer's own length; how many came near it (over 80%) or late (over 150%). For the dropout log. */
    struct Timing { double maxMs = 0, maxGapMs = 0, budgetMs = 0; int over = 0, late = 0; int64_t calls = 0, samples = 0, minN = 0, maxN = 0; double seconds = 0; };
    Timing takeTiming();
    /** Dropouts the driver counted since the device opened (-1: unknown). */
    int xrunCount() const;
    /** Inputs and outputs the device has switched on. */
    juce::String activeChannels() const;
    /** Closes and reopens the device as it was. */
    void reopen();
    /** The driver's own settings window (ASIO). */
    bool showControlPanel();
    void close();
    bool isOpen() const { return deviceManager.getCurrentAudioDevice() != nullptr; }

    double sampleRate() const { return sr.load(); }
    juce::String deviceName() const;
    /** From a click written to the output to a note played to it arriving at the input, as the driver reports, s. */
    double roundTripLatency() const;
    double inputLatency() const;
    double outputLatency() const;
    /** The audio clock: the start of the block being processed, s. */
    double now() const { return (double) counter.load() / sr.load(); }

    // ---- input
    void setChannelMode (int mode) { channelMode = mode; }   // -1 automatic, 0 or 1
    void setInputGain (float g) { inGain = g; }
    void setGate (bool on, float marginDb) { gateOn = on; gateMarginDb = marginDb; }

    // ---- monitor
    struct Monitor
    {
        bool enabled = false;
        float inDb = 0, volDb = -6;
        bool dist = false;
        int distType = 0;                                  // 0 overdrive, 1 distortion, 2 fuzz
        float drive = 0.5f, tone = 0.5f, levelDb = -12;
        bool cab = true;
    };
    void setMonitor (const Monitor& m);

    struct AmpResult { bool ok = false; double loudness = 0, trimDb = 0, expectedRate = 0; juce::String error; };
    /** Loads a NAM model from its JSON text (empty: no amp) and matches its level. */
    AmpResult loadAmp (const juce::String& json);

    // ---- metronome
    struct Tone
    {
        double at = 0;                // audio clock, s
        float freq = 1000, freqEnd = 0, sweep = 0;   // exponential glide to freqEnd over sweep s
        float attack = 0.001f, decay = 0.05f, stop = 0.06f, peak = 0.5f;
        int wave = 0;                 // 0 sine, 1 triangle
    };
    void addTones (const std::vector<Tone>& tones);
    /** Drops every tone not yet over, so a new run of clicks starts clean. */
    void cancelTones();

    // ---- to the interface
    static constexpr int blockSize = 1024;
    struct Block { double t; std::array<float, blockSize> dry, wet; };
    /** Takes the blocks ready since last time. */
    void takeBlocks (std::vector<Block>& out);

    struct ChannelReport { int sel = 0, channels = 0; float db[2] { -120, -120 }; float floorDb = 0; bool hasFloor = false; bool gateOpen = true; };
    ChannelReport channelReport() const;

private:
    void audioDeviceIOCallbackWithContext (const float* const* inputs, int numIn, float* const* outputs, int numOut,
                                           int n, const juce::AudioIODeviceCallbackContext&) override;
    void audioDeviceAboutToStart (juce::AudioIODevice*) override;
    void audioDeviceStopped() override;

    void capture (const float* const* inputs, int numIn, float* dry, int n);
    void process (const float* dry, float* wet, float* out, int n);
    void renderTones (float* out, int n);
    void prepareChain();
    void updateFilters();

    juce::AudioDeviceManager deviceManager;
    std::atomic<double> sr { 48000 };
    std::atomic<int64_t> counter { 0 };
    std::atomic<double> tMax { 0 }, tMaxGap { 0 }, tBudget { 0 };
    std::atomic<int> tOver { 0 }, tLate { 0 };
    std::atomic<int64_t> tCalls { 0 }, tLastStart { 0 }, tSamples { 0 }, tSince { 0 };
    std::atomic<int> tMinN { 1 << 30 }, tMaxN { 0 };
    int maxBlock = 512;

    // input
    std::atomic<int> channelMode { -1 };
    std::atomic<float> inGain { 1 }, gateMarginDb { 10 };
    std::atomic<bool> gateOn { true };
    float power[2] {}, ms = 0, floorDb = std::numeric_limits<float>::quiet_NaN(), det = 0, g = 1;
    int sel = 0, hold = 0, numInputs = 0, openChannel = -1, openOutChannel = -1;
    bool open_ = true;
    std::atomic<int> repSel { 0 }, repChannels { 0 };
    std::atomic<float> repDb0 { -120 }, repDb1 { -120 }, repFloor { 0 };
    std::atomic<bool> repHasFloor { false }, repGate { true };

    // monitor
    std::atomic<bool> monEnabled { false }, distOn { false }, cabOn { true };
    std::atomic<float> ampTrimDb { 0 }, volDb { -6 }, drive { 0.5f }, toneAmt { 0.5f }, levelDb { -12 };
    std::atomic<int> distType { 0 };
    std::atomic<float> normDb { 0 };
    std::atomic<int> shaperVersion { 0 };
    int shaperBuilt = -1;
    std::vector<float> curve;
    struct Biquad
    {
        double b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0, z1 = 0, z2 = 0;
        float process (float x) { double y = b0 * x + z1; z1 = b1 * x - a1 * y + z2; z2 = b2 * x - a2 * y; return (float) y; }
        void reset() { z1 = z2 = 0; }
    };
    Biquad tight, hump, toneLp, cabF[6];
    float toneFreqBuilt = -1;
    std::unique_ptr<juce::dsp::Oversampling<float>> oversampler;
    juce::SmoothedValue<float> sTrim, sPedalWet, sLevel, sNorm, sCabWet, sGate, sVol;
    juce::dsp::Compressor<float> limiter;
    std::vector<float> bufA, bufB, bufC, namIn, namOut;

    juce::SpinLock modelLock;
    std::unique_ptr<nam::DSP> model;

    // tones
    struct Active { Tone t; int64_t start; double phase; int gen; };
    juce::SpinLock toneLock;
    std::vector<std::pair<Tone, int>> pending;
    std::vector<Active> active;
    std::atomic<int> toneGen { 0 };

    // blocks to the interface
    juce::AbstractFifo fifo { 512 };
    std::vector<Block> ring { 512 };
    Block building {};
    int buildN = 0;
    std::vector<float> dryBuf, wetBuf, outBuf;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (AudioEngine)
};
