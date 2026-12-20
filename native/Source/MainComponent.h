#pragma once

#include <juce_gui_extra/juce_gui_extra.h>

#include <optional>

#include "AudioEngine.h"

/**
 * The window: the web app in a browser view, wired to the native audio engine. The page calls the engine's
 * functions (audioOpen, monitorSet, tones…) and gets events back: "audio" with blocks of dry and wet sound
 * stamped with the audio clock, "channels" with the input level report.
 */
class MainComponent : public juce::Component, private juce::Timer
{
public:
    MainComponent();
    ~MainComponent() override;

    void resized() override;

private:
    void timerCallback() override;
    std::optional<juce::WebBrowserComponent::Resource> resource (const juce::String& url);
    juce::WebBrowserComponent::Options options();

    AudioEngine engine;
    std::unique_ptr<juce::WebBrowserComponent> browser;
    std::vector<AudioEngine::Block> blocks;
    int ticks = 0;
    /** Dropouts seen so far, and when the device was last reopened after one (ms). */
    int seenXruns = 0;
    juce::uint32 reopenedAt = 0;
    /** "Save as": the dialog, and the one file the page may then write, chosen by the person in it. */
    std::unique_ptr<juce::FileChooser> chooser;
    juce::File saveTarget;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (MainComponent)
};
