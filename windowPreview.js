import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';


const OPEN_TIMEOUT = 400;
const SWITCH_TIMEOUT = 100;
const CLOSE_TIMEOUT = 300;
const ANIMATION_TIME = 150;
const PREVIEW_ASPECT_RATIO = 16 / 10;
const MARGIN = 4;

export function getPreviewWindows(app) {
    return app.get_windows()
        .filter(window => !window.skip_taskbar)
        .sort((window1, window2) => window1.get_stable_sequence() - window2.get_stable_sequence());
}

const WindowPreview = GObject.registerClass({
    Signals: { 'activated': {} },
}, class WindowPreview extends St.Widget {
    _init(window, app, width, height) {
        super._init({
            style_class: 'dash-in-panel-preview',
            layout_manager: new Clutter.BoxLayout({ orientation: Clutter.Orientation.VERTICAL }),
            reactive: true,
            track_hover: true,
        });

        this._window = window;

        let header = new St.BoxLayout({
            style_class: 'dash-in-panel-preview-header',
            width,
        });
        header.add_child(app.create_icon_texture(16));

        this._title = new St.Label({
            style_class: 'dash-in-panel-preview-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._title);
        this._syncTitle();
        window.connectObject('notify::title', this._syncTitle.bind(this), this);

        this._closeButton = new St.Button({
            style_class: 'dash-in-panel-preview-close',
            child: new St.Icon({ icon_name: 'window-close-symbolic', icon_size: 12 }),
            y_align: Clutter.ActorAlign.CENTER,
            opacity: 0,
            visible: window.can_close(),
        });
        this._closeButton.connect('clicked', () => window.delete(global.get_current_time()));
        header.add_child(this._closeButton);

        let thumbnail = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width,
            height,
        });
        let clone = this._createClone(width, height);
        if (clone)
            thumbnail.add_child(clone);

        this.add_child(header);
        this.add_child(thumbnail);

        this.connect('notify::hover', () => (this._closeButton.opacity = this.hover ? 255 : 0));
        this.connect('button-release-event', this._onButtonRelease.bind(this));
    }

    // The window actor covers the buffer rect, which includes client-side
    // shadows: scale the clone to fit the frame rect and clip the shadows away.
    _createClone(width, height) {
        let windowActor = this._window.get_compositor_private();
        if (!windowActor)
            return null;

        let frameRect = this._window.get_frame_rect();
        let bufferRect = this._window.get_buffer_rect();
        let scale = Math.min(width / frameRect.width, height / frameRect.height, 1);

        let frame = new Clutter.Actor({
            clip_to_allocation: true,
            width: Math.round(frameRect.width * scale),
            height: Math.round(frameRect.height * scale),
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
        });

        frame.add_child(new Clutter.Clone({
            source: windowActor,
            x: Math.round((bufferRect.x - frameRect.x) * scale),
            y: Math.round((bufferRect.y - frameRect.y) * scale),
            width: Math.round(bufferRect.width * scale),
            height: Math.round(bufferRect.height * scale),
        }));

        return frame;
    }

    _syncTitle() {
        this._title.text = this._window.title ?? '';
    }

    _onButtonRelease(actor, event) {
        switch (event.get_button()) {
            case Clutter.BUTTON_PRIMARY:
                if (!this._closeButton.hover) {
                    this.emit('activated');
                    Main.activateWindow(this._window);
                }
                break;
            case Clutter.BUTTON_MIDDLE:
                if (this._window.can_close())
                    this._window.delete(global.get_current_time());
                break;
        }

        return Clutter.EVENT_STOP;
    }
});

// Popup below the panel showing the windows of the hovered dash item.
// It opens after hovering an app icon, follows the pointer to other icons,
// and closes shortly after the pointer leaves both the icon and the popup.
export const WindowPreviewMenu = GObject.registerClass(
    class WindowPreviewMenu extends St.BoxLayout {
        _init(settings) {
            super._init({
                style_class: 'popup-menu-content dash-in-panel-preview-menu',
                reactive: true,
                track_hover: true,
                visible: false,
            });

            this._settings = settings;
            this._item = null;
            this._app = null;
            this._pendingItem = null;
            this._openTimeout = null;
            this._closeTimeout = null;

            Main.layoutManager.addChrome(this);

            this.connect('notify::hover', this._onHoverChanged.bind(this));
            this.connect('destroy', this._onDestroy.bind(this));
            Main.overview.connectObject(
                'showing', () => this.close(),
                'hiding', () => this.close(),
                'item-drag-begin', () => this.close(),
                this);
        }

        // Called whenever the hover or tooltip state of a dash item changes.
        syncHover(item) {
            if (item.child.shouldShowTooltip() && getPreviewWindows(item.child.app).length)
                this._requestOpen(item);
            else if (item === this._pendingItem || (item === this._item && !this._pendingItem))
                this._requestClose();
        }

        close() {
            this._removeOpenTimeout();
            this._removeCloseTimeout();
            this._pendingItem = null;

            if (!this._item)
                return;

            this._disconnectItem();
            this.ease({
                opacity: 0,
                duration: ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    this.hide();
                    this.destroy_all_children();
                },
            });
        }

        _requestOpen(item) {
            this._removeCloseTimeout();

            if (item === this._item) {
                this._removeOpenTimeout();
                this._pendingItem = null;
                return;
            }

            if (item === this._pendingItem)
                return;

            this._removeOpenTimeout();
            this._pendingItem = item;
            this._openTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._item ? SWITCH_TIMEOUT : OPEN_TIMEOUT, () => {
                this._openTimeout = null;
                this._pendingItem = null;
                this._open(item);

                return GLib.SOURCE_REMOVE;
            });
        }

        _requestClose() {
            this._removeOpenTimeout();
            this._pendingItem = null;

            if (!this._item || this._closeTimeout)
                return;

            this._closeTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLOSE_TIMEOUT, () => {
                this._closeTimeout = null;
                if (!this.hover && !this._item?.child?.hover)
                    this.close();

                return GLib.SOURCE_REMOVE;
            });
        }

        _onHoverChanged() {
            if (this.hover)
                this._removeCloseTimeout();
            else if (!this._pendingItem)
                this._requestClose();
        }

        _open(item) {
            if (item !== this._item) {
                this._disconnectItem();

                this._item = item;
                this._app = item.child.app;
                this._app.connectObject('windows-changed', () => this._rebuild(), this);
                this._item.connectObject('destroy', () => this.close(), this);
            }

            // Show before building: Clutter keeps a hidden actor's cached
            // preferred size when its children change, which breaks measuring.
            this.remove_all_transitions();
            if (!this.visible) {
                this.opacity = 0;
                this.show();
            }

            this._rebuild();
            if (!this._item)
                return;

            item.hideLabel();

            this.ease({
                opacity: 255,
                duration: ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }

        _rebuild() {
            let windows = getPreviewWindows(this._app);
            if (!windows.length) {
                this.close();
                return;
            }

            let scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
            let monitor = Main.layoutManager.primaryMonitor;
            let height = this._settings.get_int('preview-size') * scaleFactor;
            let width = Math.round(height * PREVIEW_ASPECT_RATIO);

            this._fill(windows, width, height);

            // Shrink the thumbnails if there are too many windows to fit the monitor
            let maxWidth = monitor.width - 2 * MARGIN * scaleFactor;
            let [, naturalWidth] = this.get_preferred_width(-1);
            if (naturalWidth > maxWidth) {
                let thumbnailsWidth = windows.length * width;
                let shrink = Math.max((maxWidth - (naturalWidth - thumbnailsWidth)) / thumbnailsWidth, 0.1);
                this._fill(windows, Math.floor(width * shrink), Math.floor(height * shrink));
            }

            this._updatePosition();
        }

        _fill(windows, width, height) {
            this.destroy_all_children();

            for (let window of windows) {
                let preview = new WindowPreview(window, this._app, width, height);
                preview.connect('activated', () => this.close());
                this.add_child(preview);
            }
        }

        _updatePosition() {
            let scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
            let monitor = Main.layoutManager.primaryMonitor;
            let [iconX] = this._item.child.get_transformed_position();
            let [iconWidth] = this._item.child.get_transformed_size();
            let [, panelY] = Main.panel.get_transformed_position();
            let [, width] = this.get_preferred_width(-1);

            let margin = MARGIN * scaleFactor;

            let x = Math.round(iconX + (iconWidth - width) / 2);
            x = Math.clamp(x, monitor.x + margin, monitor.x + monitor.width - width - margin);
            let y = panelY + Main.panel.height + margin;

            this.set_position(x, y);
        }

        _disconnectItem() {
            this._app?.disconnectObject(this);
            this._item?.disconnectObject(this);
            this._app = null;
            this._item = null;
        }

        _removeOpenTimeout() {
            if (this._openTimeout) {
                GLib.Source.remove(this._openTimeout);
                this._openTimeout = null;
            }
        }

        _removeCloseTimeout() {
            if (this._closeTimeout) {
                GLib.Source.remove(this._closeTimeout);
                this._closeTimeout = null;
            }
        }

        _onDestroy() {
            this._removeOpenTimeout();
            this._removeCloseTimeout();
            this._disconnectItem();
            Main.overview.disconnectObject(this);
        }
    });
