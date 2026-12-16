# Гитарный тренер — приложение для компьютера

Тот же интерфейс, что на сайте, в окне JUCE. Звук (вход, усилитель NAM, дисторшн, кабинет, метроном,
отсчёт времени записи) — в нативном движке: задержка в наушниках задаётся звуковой картой, а не браузером.

## Сборка (macOS)

```sh
# зависимости, один раз
mkdir -p native/deps && cd native/deps
git clone --depth 1 --branch 8.0.15 https://github.com/juce-framework/JUCE.git JUCE
git clone --depth 1 --branch v0.6.0 --recurse-submodules --shallow-submodules \
    https://github.com/sdatkinson/NeuralAmpModelerCore.git NAMCore
cd ../..

npm run build                                    # веб-часть в dist/
cmake -S native -B native/build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build native/build                       # и после каждого npm run build
open "native/build/GuitarTutor_artefacts/Release/Guitar Tutor.app"
```

Windows (не проверено): то же, драйверы WASAPI и DirectSound; для ASIO — SDK Steinberg и
`-DASIO_SDK_DIR=путь/к/asiosdk`.

## Как устроено

- `Source/AudioEngine.*` — звуковая карта и цепочка: выбор входа, усиление, гейт → педаль → NAM →
  выравнивание громкости → кабинет → громкость → лимитер; щелчки метронома по сэмплам. Время — счётчик
  сэмплов карты: им помечены блоки звука для страницы и по нему ставятся щелчки, поэтому запись совпадает
  со щелчками точно (проверено петлёй BlackHole: ±0 мс).
- `Source/MainComponent.*` — окно с WebView: отдаёт `dist/` из бандла и связывает страницу с движком.
- `../src/wave/native-audio.ts` — мост на стороне страницы; без приложения его нет, и сайт работает на Web Audio.
- Файл → «Аудио настройки…» — драйвер, устройства, вход с гитарой, частота, буфер, панель драйвера ASIO.

## Отладка

- `GT_MUTE=1` — ничего не выводить на выход (прогоны рядом с живым микрофоном).
- `GT_DEV_SCRIPT=файл.js` — выполнить скрипт на странице после загрузки; консоль страницы идёт в stderr.
- `GT_WEB_URL=http://localhost:5173` — грузить интерфейс с dev-сервера Vite.

Через динамики компьютера звук гитары сам не включается: микрофон услышит их, и начнётся завывание.
