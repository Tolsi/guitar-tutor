# Гитарный тренер as a desktop app: the web interface in a JUCE window, the sound (input, amp, metronome,
# recording clock) in a native engine for low latency.
#
#   npm run build                       # the web app, into ../dist
#   cmake -S native -B native/build -G Ninja -DCMAKE_BUILD_TYPE=Release
#   cmake --build native/build
#
# JUCE and NeuralAmpModelerCore are expected in native/deps (see native/README.md).

cmake_minimum_required(VERSION 3.22)

# The version: major.minor of package.json and the number of commits (as the web build counts it, vite.config.ts).
file(READ ${CMAKE_CURRENT_SOURCE_DIR}/../package.json GT_PACKAGE)
string(JSON GT_BASE GET "${GT_PACKAGE}" version)
string(REGEX MATCH "^[0-9]+\\.[0-9]+" GT_BASE "${GT_BASE}")
execute_process(COMMAND git rev-list --count HEAD WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}
                OUTPUT_VARIABLE GT_BUILD OUTPUT_STRIP_TRAILING_WHITESPACE ERROR_QUIET)
execute_process(COMMAND git rev-parse --short HEAD WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}
                OUTPUT_VARIABLE GT_COMMIT OUTPUT_STRIP_TRAILING_WHITESPACE ERROR_QUIET)
if(NOT GT_BUILD)
    set(GT_BUILD 0)
endif()
project(GuitarTutor VERSION ${GT_BASE}.${GT_BUILD} LANGUAGES C CXX)
message(STATUS "Guitar Tutor ${PROJECT_VERSION} (${GT_COMMIT})")
# A new commit configures again, so a local build does not keep the old number.
if(EXISTS ${CMAKE_CURRENT_SOURCE_DIR}/../.git/logs/HEAD)
    set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS ${CMAKE_CURRENT_SOURCE_DIR}/../.git/logs/HEAD)
endif()
if(APPLE)
    enable_language(OBJC OBJCXX)
endif()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_OSX_DEPLOYMENT_TARGET "12.0" CACHE STRING "")

set(DEPS ${CMAKE_CURRENT_SOURCE_DIR}/deps)
add_subdirectory(${DEPS}/JUCE ${CMAKE_BINARY_DIR}/JUCE)

juce_add_gui_app(GuitarTutor
    PRODUCT_NAME "Guitar Tutor"
    BUNDLE_ID si.tol.guitartutor
    COMPANY_NAME "tol.si"
    MICROPHONE_PERMISSION_ENABLED TRUE
    MICROPHONE_PERMISSION_TEXT "Гитарный тренер слушает гитару со звуковой карты."
    CAMERA_PERMISSION_ENABLED TRUE
    CAMERA_PERMISSION_TEXT "Гитарный тренер смотрит на правую руку при игре боем."
    NEEDS_WEB_BROWSER TRUE
    NEEDS_WEBVIEW2 TRUE)

# NeuralAmpModelerCore: the amp models, with Eigen and nlohmann/json.
file(GLOB NAM_SOURCES ${DEPS}/NAMCore/NAM/*.cpp ${DEPS}/NAMCore/NAM/*/*.cpp)
if(MSVC)
    set_source_files_properties(${NAM_SOURCES} PROPERTIES COMPILE_OPTIONS "/w;/O2")
else()
    set_source_files_properties(${NAM_SOURCES} PROPERTIES COMPILE_OPTIONS "-w;-O3")
endif()

target_sources(GuitarTutor PRIVATE
    Source/Main.cpp
    Source/MainComponent.cpp
    Source/AudioEngine.cpp
    ${NAM_SOURCES})

target_include_directories(GuitarTutor PRIVATE
    ${DEPS}/NAMCore
    ${DEPS}/NAMCore/NAM
    ${DEPS}/NAMCore/Dependencies/eigen
    ${DEPS}/NAMCore/Dependencies/nlohmann)

target_compile_definitions(GuitarTutor PRIVATE
    JUCE_WEB_BROWSER=1
    JUCE_USE_CURL=0
    JUCE_APPLICATION_NAME_STRING="$<TARGET_PROPERTY:GuitarTutor,JUCE_PRODUCT_NAME>"
    JUCE_APPLICATION_VERSION_STRING="$<TARGET_PROPERTY:GuitarTutor,JUCE_VERSION>"
    GT_DIST_DIR="${CMAKE_CURRENT_SOURCE_DIR}/../dist"
    GT_COMMIT="${GT_COMMIT}"
    NAM_SAMPLE_FLOAT
    NAM_ENABLE_A2_FAST)

# Windows: WASAPI always; ASIO with Steinberg's SDK (-DASIO_SDK_DIR=…/asiosdk). No DirectSound: it lost a fifth of
# the input on a test machine, and WASAPI does better on latency anyway.
if(WIN32)
    target_compile_definitions(GuitarTutor PRIVATE JUCE_WASAPI=1 JUCE_DIRECTSOUND=0 JUCE_USE_WIN_WEBVIEW2_WITH_STATIC_LINKING=1)
    if(ASIO_SDK_DIR)
        target_compile_definitions(GuitarTutor PRIVATE JUCE_ASIO=1)
        target_include_directories(GuitarTutor PRIVATE ${ASIO_SDK_DIR}/common)
    endif()
endif()

# Linux: ALSA, and JACK (also how the build machine tests the sound, with JACK's dummy driver).
if(UNIX AND NOT APPLE)
    target_compile_definitions(GuitarTutor PRIVATE JUCE_JACK=1 JUCE_JACK_CLIENT_NAME="GuitarTutor")
endif()

target_link_libraries(GuitarTutor PRIVATE
    juce::juce_gui_extra
    juce::juce_audio_utils
    juce::juce_dsp
    juce::juce_recommended_config_flags
    juce::juce_recommended_lto_flags)

# The built web app goes inside the bundle, on every build (it changes without the app being relinked).
# On macOS into the bundle's Resources, elsewhere into a "web" folder next to the executable.
if(APPLE)
    set(GT_WEB_DEST "$<TARGET_BUNDLE_CONTENT_DIR:GuitarTutor>/Resources/web")
else()
    set(GT_WEB_DEST "$<TARGET_FILE_DIR:GuitarTutor>/web")
endif()
add_custom_target(GuitarTutorWeb ALL
    COMMAND ${CMAKE_COMMAND} -E rm -rf "${GT_WEB_DEST}"
    COMMAND ${CMAKE_COMMAND} -E copy_directory "${CMAKE_CURRENT_SOURCE_DIR}/../dist" "${GT_WEB_DEST}"
    COMMENT "Copying the web app next to the app")
add_dependencies(GuitarTutorWeb GuitarTutor)
