import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SERVICE = 'io.github.CornerChat';
const PATH = '/io/github/CornerChat';
const KEY = 'toggle-chat';
const POSITION_KEY = 'custom-position';
const AUTO_HIDE_DELAY_MS = 450;
const EDGE_MARGIN = 16;
const AVATAR_TONES = ['blue', 'violet', 'teal', 'amber'];
const FILE_STATUS = {
    offering: '正在发送邀请',
    offered: '等待对方接收',
    offer_failed: '发送失败',
    available: '待接收',
    receiving: '接收中',
    receive_failed: '接收失败',
    saved: '已保存',
    declined: '已拒绝',
    saved_remote: '对方已接收',
    declined_remote: '对方已拒绝',
};
const WINDOW_INTERFACE = `<node><interface name="io.github.CornerChat.Window">
    <method name="Show"><arg type="b" direction="out"/></method>
</interface></node>`;

function fitPosition(area, width, height, x, y) {
    return [
        Math.max(area.x + EDGE_MARGIN, Math.min(x, area.x + area.width - width - EDGE_MARGIN)),
        Math.max(area.y + EDGE_MARGIN, Math.min(y, area.y + area.height - height - EDGE_MARGIN)),
    ];
}

function column(style_class = '') {
    return new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class});
}

function label(text, style_class = '', ellipsize = Pango.EllipsizeMode.NONE) {
    const actor = new St.Label({text, style_class});
    actor.clutter_text.set_single_line_mode(ellipsize !== Pango.EllipsizeMode.NONE);
    actor.clutter_text.set_line_wrap(ellipsize === Pango.EllipsizeMode.NONE);
    actor.clutter_text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
    actor.clutter_text.set_ellipsize(ellipsize);
    return actor;
}

function updateAvatar(actor, {id, nick}) {
    const tone = AVATAR_TONES[Number.parseInt(id.slice(0, 2), 16) % AVATAR_TONES.length];
    const [initial] = nick.trim();
    actor.style_class = `corner-chat-avatar corner-chat-avatar-${tone}`;
    actor.child.text = initial ?? '?';
}

function avatar(peer = null) {
    const initial = new St.Label({x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
    const actor = new St.Bin({child: initial, y_align: Clutter.ActorAlign.CENTER});
    if (peer)
        updateAvatar(actor, peer);
    return actor;
}

function button(caption, handler, style = '') {
    const actor = new St.Button({label: caption, style_class: `corner-chat-button ${style}`,
        can_focus: true, x_align: Clutter.ActorAlign.START});
    actor.connect('clicked', handler);
    return actor;
}

function iconButton(icon_name, accessible_name, handler, style = '') {
    const actor = new St.Button({child: new St.Icon({icon_name, icon_size: 16}),
        accessible_name, can_focus: true, style_class: `corner-chat-icon-button ${style}`});
    actor.connect('clicked', handler);
    return actor;
}

function scroll(child) {
    const actor = new St.ScrollView({style_class: 'corner-chat-scroll', overlay_scrollbars: true,
        hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
        x_expand: true});
    actor.set_child(child);
    return actor;
}

function entry(hint_text, text = '') {
    const field = new St.Entry({hint_text, text, reactive: true, can_focus: true, x_expand: true,
        style_class: 'corner-chat-entry'});
    field.set_cursor_type(Clutter.CursorType.TEXT);
    return field;
}

export default class CornerChat extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._cancellable = new Gio.Cancellable();
        this._state = {nick: '', peers: [], messages: []};
        this._drafts ??= new Map();
        this._mode = 'pill';
        this._view = 'list';
        this._peer = '';
        this._rendered = null;
        this._monitor = Main.layoutManager.primaryIndex;
        this._syncing = false;
        this._busy = false;
        this._quitting = false;
        this._chooser = null;
        this._scrollIdle = 0;
        this._autoHide = 0;
        this._drag = null;
        this._viewPointer = null;
        this._generation = (this._generation ?? 0) + 1;

        this._root = column('corner-chat');
        this._escapeSignal = global.stage.connect('captured-event', (_actor, event) => {
            if (this._mode !== 'open' || event.type() !== Clutter.EventType.KEY_PRESS ||
                event.get_key_symbol() !== Clutter.KEY_Escape)
                return Clutter.EVENT_PROPAGATE;
            const focus = global.stage.get_key_focus();
            if (!focus || !this._root.contains(focus))
                return Clutter.EVENT_PROPAGATE;
            if (this._options.visible)
                this._setOptions(false);
            else if (this._view === 'search')
                this._go('thread', this._peer);
            else
                this._setMode('pill');
            return Clutter.EVENT_STOP;
        });
        this._buildFrame();
        Main.layoutManager.addTopChrome(this._root, {trackFullscreen: false});
        this._entryClickFilter = Clutter.Event.add_filter(null, (event, actor) => {
            if (this._mode !== 'open' || event.type() !== Clutter.EventType.BUTTON_PRESS ||
                event.get_button() !== Clutter.BUTTON_PRIMARY || !actor ||
                !this._panel.contains(actor) || global.stage.get_grab_actor())
                return Clutter.EVENT_PROPAGATE;
            // Set keyboard focus before the press is queued for actor dispatch. A key
            // arriving in the same frame would otherwise still go to the Wayland window.
            const field = actor instanceof St.Entry ? actor : actor.get_parent();
            if (field instanceof St.Entry)
                field.clutter_text.grab_key_focus();
            else if (actor === this._inputBar || actor === this._inputBar?.get_parent())
                this._focus();
            return Clutter.EVENT_PROPAGATE;
        });
        const appearance = St.Settings.get();
        this._appearanceSignal = appearance.connect('notify::color-scheme', () => this._applyAppearance());
        this._applyAppearance();
        this._cornerSignal = this._settings.connect('changed::corner', () => {
            this._settings.reset(POSITION_KEY);
            this._place();
        });
        this._positionSignal = this._settings.connect(`changed::${POSITION_KEY}`, () => this._place());
        this._monitorSignal = Main.layoutManager.connect('monitors-changed', () => this._place());
        this._areaSignal = global.display.connect('workareas-changed', () => this._place());
        Main.wm.addKeybinding(KEY, this._settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL, () => this._toggle());
        this._windowEndpoint = Gio.DBusExportedObject.wrapJSObject(WINDOW_INTERFACE, {
            Show: () => {
                if (this._quitting)
                    return false;
                if (this._mode !== 'open')
                    this._setMode('open');
                return true;
            },
        });
        this._windowEndpoint.export(Gio.DBus.session, `${PATH}/Window`);

        this._setMode('pill');
        this._refresh();
        this._poll = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    disable() {
        this._generation++;
        this._mode = 'hidden';
        this._windowEndpoint.unexport();
        this._windowEndpoint = null;
        this._drag?.gesture.cancel();
        this._cancelAutoHide();
        if (this._poll)
            GLib.Source.remove(this._poll);
        this._poll = 0;
        if (this._scrollIdle)
            GLib.Source.remove(this._scrollIdle);
        this._scrollIdle = 0;
        this._cancellable.cancel();
        this._chooser?.force_exit();
        this._chooser = null;
        Main.wm.removeKeybinding(KEY);
        this._settings.disconnect(this._cornerSignal);
        this._settings.disconnect(this._positionSignal);
        St.Settings.get().disconnect(this._appearanceSignal);
        Main.layoutManager.disconnect(this._monitorSignal);
        global.display.disconnect(this._areaSignal);
        global.stage.disconnect(this._escapeSignal);
        Clutter.Event.remove_filter(this._entryClickFilter);
        this._returnFocus();
        this._root.destroy();
        this._root = null;
        this._settings = null;
        this._cancellable = null;
        this._originalWindow = null;
    }

    _buildFrame() {
        const preview = new St.BoxLayout({style_class: 'corner-chat-pill-content'});
        preview.add_child(new St.Icon({icon_name: 'mail-message-new-symbolic', icon_size: 16}));
        this._badge = label('', 'corner-chat-badge');
        preview.add_child(this._badge);
        this._pill = new St.Button({child: preview, accessible_name: '打开角聊', can_focus: true,
            style_class: 'corner-chat-pill'});
        this._pill.connect('clicked', () => this._setMode('open'));
        this._makeDraggable(this._pill);
        this._root.add_child(this._pill);

        this._panel = column('corner-chat-panel');
        this._panel.reactive = true;
        this._panel.track_hover = true;
        this._panel.connect('notify::hover', () => {
            this._cancelAutoHide();
            const viewPointer = this._viewPointer;
            this._viewPointer = null;
            if (this._mode !== 'open' || this._panel.hover || this._drag || this._quitting)
                return;
            // Changing views can shrink the panel without the mouse having moved.
            const [x, y] = global.get_pointer();
            if (viewPointer && x === viewPointer[0] && y === viewPointer[1])
                return;
            this._autoHide = GLib.timeout_add(GLib.PRIORITY_DEFAULT, AUTO_HIDE_DELAY_MS, () => {
                this._autoHide = 0;
                this._setMode('pill');
                return GLib.SOURCE_REMOVE;
            });
        });
        const header = new St.BoxLayout({style_class: 'corner-chat-header'});
        this._back = iconButton('go-previous-symbolic', '返回', () => {
            if (this._view === 'search')
                this._go('thread', this._peer);
            else
                this._go('list');
        });
        header.add_child(this._back);
        this._title = label('角聊', 'corner-chat-title', Pango.EllipsizeMode.END);
        this._title.y_align = Clutter.ActorAlign.CENTER;
        this._titleAvatar = avatar();
        const titleArea = new St.BoxLayout({style_class: 'corner-chat-identity', x_expand: true,
            reactive: true});
        titleArea.add_child(this._titleAvatar);
        titleArea.add_child(this._title);
        this._makeDraggable(titleArea);
        header.add_child(titleArea);
        this._searchButton = iconButton('system-search-symbolic', '搜索聊天记录',
            () => this._go('search', this._peer));
        header.add_child(this._searchButton);
        const more = iconButton('view-more-symbolic', '更多', () => this._setOptions(!this._options.visible));
        header.add_child(more);
        const windowControls = new St.BoxLayout({style_class: 'corner-chat-window-controls'});
        windowControls.add_child(iconButton('window-minimize-symbolic', '收起', () => this._setMode('pill')));
        windowControls.add_child(iconButton('window-close-symbolic', '关闭窗口', () => this._setMode('hidden'),
            'corner-chat-close'));
        header.add_child(windowControls);
        this._panel.add_child(header);
        this._options = new St.BoxLayout({style_class: 'corner-chat-actions corner-chat-menu', visible: false});
        this._settingsButton = button('设置', () => {
            this._setMode('pill');
            this.openPreferences();
        });
        this._options.add_child(this._settingsButton);
        this._options.add_child(button('退出角聊', () => this._quit(), 'corner-chat-exit'));
        this._panel.add_child(this._options);
        this._content = column();
        this._panel.add_child(this._content);
        this._notice = label('', 'corner-chat-notice');
        this._notice.hide();
        this._panel.add_child(this._notice);
        this._root.add_child(this._panel);
    }

    _applyAppearance() {
        if (St.Settings.get().color_scheme === St.SystemColorScheme.PREFER_DARK)
            this._root.add_style_class_name('corner-chat-dark');
        else
            this._root.remove_style_class_name('corner-chat-dark');
    }

    _makeDraggable(actor) {
        actor.set_cursor_type(Clutter.CursorType.GRAB);
        const pan = new Clutter.PanGesture({begin_threshold: 6, required_button: Clutter.BUTTON_PRIMARY});
        pan.connect('recognize', gesture => {
            const start = gesture.get_begin_centroid_abs();
            this._drag = {gesture, x: this._root.x - start.x, y: this._root.y - start.y};
            this._cancelAutoHide();
            actor.set_cursor_type(Clutter.CursorType.GRABBING);
        });
        pan.connect('pan-update', gesture => {
            const point = gesture.get_centroid_abs();
            this._root.set_position(this._drag.x + point.x, this._drag.y + point.y);
        });
        pan.connect('end', () => {
            this._drag = null;
            actor.set_cursor_type(Clutter.CursorType.GRAB);
            const index = global.display.get_current_monitor();
            const area = Main.layoutManager.getWorkAreaForMonitor(index);
            const [x, y] = fitPosition(area, this._root.width, this._root.height, this._root.x, this._root.y);
            this._settings.set_value(POSITION_KEY, new GLib.Variant('(bii)', [true, Math.round(x), Math.round(y)]));
            this._place();
        });
        pan.connect('cancel', () => {
            this._drag = null;
            actor.set_cursor_type(Clutter.CursorType.GRAB);
            this._place();
        });
        actor.add_action(pan);
    }

    _toggle() {
        if (this._mode === 'hidden') {
            this._monitor = global.display.get_current_monitor();
            this._setMode('open');
        } else {
            this._setMode('hidden');
        }
    }

    _setOptions(visible) {
        this._cancelAutoHide();
        this._viewPointer = global.get_pointer();
        this._options.visible = visible;
        this._place();
        if (visible)
            this._settingsButton.grab_key_focus();
        else
            this._focus();
    }

    _setMode(mode) {
        const wasOpen = this._mode === 'open';
        if (mode !== this._mode) {
            this._drag?.gesture.cancel();
            this._viewPointer = null;
        }
        this._mode = mode;
        if (mode === 'open' && !wasOpen) {
            this._originalWindow = global.display.focus_window;
            if (this._view === 'list') {
                const last = this._state.peers.find(peer => peer.id === this._lastThread) ??
                    this._state.peers.find(peer => peer.status === 'paired');
                if (last) {
                    this._view = 'thread';
                    this._peer = last.id;
                }
            }
            this._render();
        }
        if (wasOpen && mode !== 'open') {
            this._cancelAutoHide();
            this._returnFocus();
            this._options.hide();
        }
        this._root.visible = mode !== 'hidden';
        this._panel.visible = mode === 'open';
        this._pill.visible = mode === 'pill';
        this._place();
        if (mode === 'open') {
            this._focus();
            this._showLatest();
            this._refresh();
        }
    }

    _cancelAutoHide() {
        if (this._autoHide)
            GLib.Source.remove(this._autoHide);
        this._autoHide = 0;
    }

    _returnFocus() {
        const focus = global.stage.get_key_focus();
        if (focus && this._root.contains(focus)) {
            global.stage.set_key_focus(null);
            const current = global.display.focus_window;
            if (!current || current === this._originalWindow)
                this._originalWindow?.activate(global.get_current_time());
        }
        this._originalWindow = null;
    }

    _focus() {
        if (this._focusTarget)
            this._focusTarget.grab_key_focus();
    }

    _place() {
        if (this._mode === 'hidden' || this._drag)
            return;
        const [custom, x, y] = this._settings.get_value(POSITION_KEY).deepUnpack();
        const monitors = Main.layoutManager.monitors;
        const preferred = custom ? monitors.findIndex(monitor =>
            x >= monitor.x && x < monitor.x + monitor.width &&
            y >= monitor.y && y < monitor.y + monitor.height) : this._monitor;
        const index = monitors[preferred] ? preferred : Main.layoutManager.primaryIndex;
        if (index < 0)
            return;
        const area = Main.layoutManager.getWorkAreaForMonitor(index);
        const corner = this._settings.get_uint('corner');
        let width;
        if (this._mode === 'open') {
            width = Math.min(392, area.width - 2 * EDGE_MARGIN);
            const maxScrollHeight = Math.max(84, Math.min(240, area.height - 185));
            const flow = this._view === 'list' ? this._list :
                this._view === 'thread' ? this._messages : null;
            if (flow) {
                const [, naturalHeight] = flow.get_preferred_height(width - 30);
                const minScrollHeight = this._view === 'thread' ? 92 : 84;
                this._scroll.set_height(Math.min(Math.max(minScrollHeight, naturalHeight), maxScrollHeight));
            } else
                this._scroll?.set_height(maxScrollHeight);
        } else {
            [, width] = this._pill.get_preferred_width(-1);
        }
        this._root.set_width(width);
        const [, height] = this._root.get_preferred_height(width);
        const right = corner === 0 || corner === 2;
        const bottom = corner < 2;
        const targetX = custom ? x : right ? area.x + area.width : area.x;
        const targetY = custom ? y : bottom ? area.y + area.height : area.y;
        this._root.set_position(...fitPosition(area, width, height, targetX, targetY));
    }

    _go(view, peerId = '') {
        this._cancelAutoHide();
        this._viewPointer = global.get_pointer();
        this._view = view;
        this._peer = peerId;
        if (view === 'thread')
            this._lastThread = peerId;
        this._render();
        this._setNotice('');
        this._focus();
        this._refresh();
    }

    _render() {
        const peer = this._state.peers.find(item => item.id === this._peer);
        const chatView = this._view === 'thread' || this._view === 'search';
        if (chatView && !peer) {
            this._view = 'list';
            this._peer = '';
        }
        this._back.visible = this._view !== 'list';
        this._searchButton.visible = this._view === 'thread';
        this._title.text = chatView && peer ? peer.nick :
            this._view === 'add' ? '添加联系人' : '角聊';
        this._titleAvatar.visible = Boolean(chatView && peer);
        if (this._titleAvatar.visible)
            updateAvatar(this._titleAvatar, peer);
        const signature = `${this._view}:${this._peer}`;
        if (this._rendered !== signature) {
            this._rendered = signature;
            this._addAddress = null;
            this._inputBar = null;
            this._content.destroy_all_children();
            this._scroll = null;
            this._listKey = null;
            this._messageKey = null;
            this._focusTarget = null;
            if (this._view === 'add')
                this._buildAdd();
            else if (this._view === 'thread')
                this._buildThread();
            else if (this._view === 'search')
                this._buildSearch();
            else
                this._buildList();
        }
        if (this._view === 'thread')
            this._updateMessages();
        else if (this._view === 'list')
            this._updateList();
    }

    _buildList() {
        const content = column('corner-chat-list-content');
        this._list = column('corner-chat-list');
        this._scroll = scroll(this._list);
        content.add_child(this._scroll);
        this._focusTarget = button('添加联系人', () => this._go('add'), 'corner-chat-primary');
        content.add_child(this._focusTarget);
        this._content.add_child(content);
    }

    _updateList() {
        const key = JSON.stringify(this._state.peers);
        if (this._listKey === key)
            return;
        this._listKey = key;
        this._list.destroy_all_children();
        if (this._state.peers.length === 0) {
            const empty = label('还没有会话', 'corner-chat-empty');
            empty.x_align = Clutter.ActorAlign.CENTER;
            this._list.add_child(empty);
        }
        for (const peer of this._state.peers) {
            const address = peer.port === 42177 ? peer.ip : `${peer.ip}:${peer.port}`;
            const identity = new St.BoxLayout({style_class: 'corner-chat-contact-identity', x_expand: true});
            identity.add_child(avatar(peer));
            const details = column('corner-chat-contact-details');
            details.x_expand = true;
            details.add_child(label(peer.nick, 'corner-chat-contact-name', Pango.EllipsizeMode.END));
            details.add_child(label(address, 'corner-chat-muted'));
            identity.add_child(details);
            if (peer.status === 'paired') {
                if (peer.unread) {
                    const badge = label(peer.unread > 99 ? '99+' : String(peer.unread), 'corner-chat-badge');
                    badge.y_align = Clutter.ActorAlign.CENTER;
                    identity.add_child(badge);
                }
                const row = new St.Button({child: identity, can_focus: true, x_expand: true,
                    style_class: 'corner-chat-contact corner-chat-contact-button',
                    accessible_name: peer.unread ? `${peer.nick}，${peer.unread} 条未读` : peer.nick});
                row.connect('clicked', () => this._go('thread', peer.id));
                this._list.add_child(row);
                continue;
            }
            const row = column('corner-chat-contact');
            const incoming = peer.status === 'incoming';
            row.add_child(identity);
            row.add_child(label(`${incoming ? '收到邀请' : '等待接受'}  ${peer.code}`, 'corner-chat-muted'));
            if (incoming) {
                const actions = new St.BoxLayout({style_class: 'corner-chat-actions'});
                actions.add_child(button('码一致，接受', () => this._perform(async () => {
                    await this._request('accept', {peer: peer.id});
                    await this._refresh();
                    this._go('thread', peer.id);
                }), 'corner-chat-primary'));
                actions.add_child(button('拒绝', () => this._perform(async () => {
                    await this._request('decline', {peer: peer.id});
                    await this._refresh();
                })));
                row.add_child(actions);
            }
            this._list.add_child(row);
        }
    }

    _buildAdd() {
        const form = column('corner-chat-form');
        const ownAddress = label('正在读取本机地址…', 'corner-chat-local-address');
        this._addAddress = ownAddress;
        const nick = entry('我的昵称', this._state.nick);
        const ip = entry('对方 IP，例如 192.168.1.23');
        form.add_child(ownAddress);
        const profile = new St.BoxLayout({style_class: 'corner-chat-actions'});
        profile.add_child(nick);
        const saveName = () => this._perform(async () => {
            const name = await this._request('rename', {nick: nick.get_text()});
            this._state.nick = name;
            if (this._addAddress === ownAddress)
                nick.set_text(name);
        });
        profile.add_child(button('保存昵称', saveName));
        nick.clutter_text.connect('activate', saveName);
        form.add_child(profile);
        form.add_child(ip);
        const actions = new St.BoxLayout({style_class: 'corner-chat-actions'});
        const devices = column('corner-chat-list');
        const deviceScroll = scroll(devices);
        deviceScroll.hide();
        const pair = () => this._perform(async () => {
            const name = nick.get_text();
            if (name !== this._state.nick)
                await this._request('rename', {nick: name});
            await this._request('pair', {address: ip.get_text()});
            this._go('list');
        });
        actions.add_child(button('发送邀请', pair, 'corner-chat-primary'));
        actions.add_child(button('发现附近设备', () => this._perform(async () => {
            this._setNotice('正在发现附近设备…');
            const {addresses, port} = await this._request('discover', {});
            if (this._addAddress !== ownAddress)
                return;
            devices.destroy_all_children();
            deviceScroll.visible = addresses.length > 0;
            for (const host of addresses) {
                const endpoint = port === 42177 ? host : `${host}:${port}`;
                devices.add_child(button(endpoint, () => {
                    ip.set_text(endpoint);
                    ip.clutter_text.grab_key_focus();
                }));
            }
            const [, height] = devices.get_preferred_height(this._root.width - 32);
            deviceScroll.set_height(Math.min(122, height));
            this._setNotice(addresses.length ? '' : '未发现附近设备。');
        })));
        form.add_child(actions);
        form.add_child(deviceScroll);
        ip.clutter_text.connect('activate', pair);
        this._content.add_child(form);
        this._focusTarget = ip.clutter_text;
        const generation = this._generation;
        this._request('profile', {}).then(({addresses, port}) => {
            if (generation !== this._generation || this._addAddress !== ownAddress)
                return;
            ownAddress.text = addresses.length ? `本机 ${addresses.map(address =>
                port === 42177 ? address : `${address}:${port}`).join('  ·  ')}` : '未找到内网 IPv4 地址';
            if (!nick.get_text())
                nick.set_text(this._state.nick);
            this._place();
        }).catch(error => {
            if (generation === this._generation && this._view === 'add')
                this._setNotice(error.message);
        });
    }

    _buildThread() {
        const peer = this._peer;
        const thread = column('corner-chat-thread');
        this._messages = column('corner-chat-messages');
        this._scroll = scroll(this._messages);
        const adjustment = this._scroll.vadjustment;
        adjustment.connect('notify::upper', () => this._showLatest());
        adjustment.connect('notify::page-size', () => this._showLatest());
        thread.add_child(this._scroll);
        const row = new St.BoxLayout({style_class: 'corner-chat-compose', reactive: true});
        const inputBar = new St.BoxLayout({style_class: 'corner-chat-input-bar', reactive: true,
            x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        inputBar.set_cursor_type(Clutter.CursorType.TEXT);
        this._inputBar = inputBar;
        const composer = entry('输入消息', this._drafts.get(peer) ?? '');
        this._focusTarget = composer.clutter_text;
        const text = composer.clutter_text;
        text.set_single_line_mode(false);
        text.set_line_wrap(true);
        text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        text.set_max_length(2000);
        text.connect('key-focus-in', () => inputBar.add_style_pseudo_class('focus'));
        text.connect('key-focus-out', () => inputBar.remove_style_pseudo_class('focus'));
        const send = () => this._perform(async () => {
            const body = composer.get_text();
            if (!body.trim())
                return;
            await this._request('send', {peer, body});
            if (this._drafts.get(peer) === body) {
                this._drafts.delete(peer);
                if (this._focusTarget === text)
                    composer.set_text('');
            }
            await this._refresh();
        });
        text.connect('key-press-event', (_actor, event) => {
            if (![Clutter.KEY_Return, Clutter.KEY_KP_Enter].includes(event.get_key_symbol()))
                return Clutter.EVENT_PROPAGATE;
            if (event.get_state() & Clutter.ModifierType.SHIFT_MASK) {
                text.delete_selection();
                let cursor = text.get_cursor_position();
                if (cursor === -1)
                    cursor = [...composer.get_text()].length;
                text.insert_text('\n', cursor);
                text.set_cursor_position(cursor + 1);
                text.set_selection_bound(cursor + 1);
            } else {
                send();
            }
            return Clutter.EVENT_STOP;
        });
        const attach = iconButton('mail-attachment-symbolic', '发送文件', () => this._perform(async () => {
            const path = await this._chooseFile('open');
            if (!path)
                return;
            await this._request('offer_file', {peer, path});
            await this._refresh();
        }), 'corner-chat-attach');
        attach.y_align = Clutter.ActorAlign.CENTER;
        row.add_child(attach);
        inputBar.add_child(composer);
        const submit = iconButton('go-up-symbolic', '发送', send, 'corner-chat-send');
        submit.set_cursor_type(Clutter.CursorType.POINTER);
        submit.y_align = Clutter.ActorAlign.CENTER;
        inputBar.add_child(submit);
        row.add_child(inputBar);
        const updateSubmit = body => {
            const ready = Boolean(body.trim());
            submit.reactive = ready;
            submit.can_focus = ready;
            if (ready)
                submit.remove_style_pseudo_class('empty');
            else
                submit.add_style_pseudo_class('empty');
        };
        updateSubmit(composer.get_text());
        text.connect('text-changed', () => {
            const body = composer.get_text();
            this._drafts.set(peer, body);
            updateSubmit(body);
        });
        thread.add_child(row);
        this._content.add_child(thread);
    }

    _updateMessages() {
        const messages = this._state.peer === this._peer ? this._state.messages : [];
        const key = JSON.stringify(messages);
        if (key === this._messageKey)
            return;
        this._messageKey = key;
        this._messages.destroy_all_children();
        for (const message of messages)
            this._addMessage(this._messages, message, this._peer);
        this._showLatest();
    }

    _buildSearch() {
        const peer = this._peer;
        const search = column('corner-chat-list-content');
        const controls = new St.BoxLayout({style_class: 'corner-chat-actions'});
        const input = entry('搜索聊天记录');
        const text = input.clutter_text;
        const status = label('', 'corner-chat-muted');
        status.hide();
        const results = column('corner-chat-messages');
        this._scroll = scroll(results);
        const find = () => this._perform(async () => {
            const keyword = input.get_text().trim();
            const {messages, more} = keyword ? await this._request('search', {peer, keyword}) :
                {messages: [], more: false};
            if (this._focusTarget !== text)
                return;
            results.destroy_all_children();
            for (const message of messages)
                this._addMessage(results, message);
            this._scroll.vadjustment.set_value(0);
            status.visible = Boolean(keyword);
            status.text = more ? '显示最近 50 条匹配' : messages.length ?
                `${messages.length} 条匹配` : '未找到匹配的消息';
            this._place();
        });
        controls.add_child(input);
        controls.add_child(iconButton('system-search-symbolic', '搜索', find));
        text.connect('activate', find);
        search.add_child(controls);
        search.add_child(status);
        search.add_child(this._scroll);
        this._content.add_child(search);
        this._focusTarget = text;
    }

    _addMessage(container, message, retryPeer = '') {
        const incoming = ['unread', 'received'].includes(message.status);
        const group = column('corner-chat-message');
        group.x_align = incoming ? Clutter.ActorAlign.START : Clutter.ActorAlign.END;
        container.add_child(group);
        if (message.file) {
            this._addFileCard(group, message, retryPeer);
            return;
        }
        const row = new St.BoxLayout({style_class: 'corner-chat-message-line', reactive: true, track_hover: true});
        const bubble = label(message.body, incoming ? 'corner-chat-bubble' :
            'corner-chat-bubble corner-chat-bubble-out');
        const copy = iconButton('edit-copy-symbolic', '复制消息', () => {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, message.body);
            copy.child.icon_name = 'object-select-symbolic';
            copy.accessible_name = '已复制';
        }, 'corner-chat-copy');
        copy.opacity = 0;
        copy.y_align = Clutter.ActorAlign.CENTER;
        const updateCopy = () => { copy.opacity = row.hover || copy.has_key_focus() ? 255 : 0; };
        row.connect('notify::hover', updateCopy);
        copy.connect('key-focus-in', updateCopy);
        copy.connect('key-focus-out', updateCopy);
        if (!incoming)
            row.add_child(copy);
        row.add_child(bubble);
        if (incoming)
            row.add_child(copy);
        group.add_child(row);
        const [, naturalWidth] = bubble.get_preferred_width(-1);
        bubble.set_width(Math.min(260, naturalWidth));
        if (retryPeer && message.status === 'failed') {
            group.add_child(button('发送失败 · 重发', () => this._perform(async () => {
                await this._request('send', {peer: retryPeer, retry: message.id});
                await this._refresh();
            }), 'corner-chat-retry'));
        } else if (retryPeer && message.status === 'sending') {
            group.add_child(label('正在发送', 'corner-chat-muted'));
        }
    }

    _addFileCard(group, message, peer) {
        const file = message.file;
        const card = column('corner-chat-file');
        const heading = new St.BoxLayout({style_class: 'corner-chat-file-heading'});
        const [contentType] = Gio.content_type_guess(file.name, null);
        const icon = new St.Icon({gicon: Gio.content_type_get_symbolic_icon(contentType), icon_size: 19,
            style_class: 'corner-chat-file-icon',
            y_align: Clutter.ActorAlign.CENTER});
        const details = column('corner-chat-file-details');
        details.x_expand = true;
        details.add_child(label(file.name, 'corner-chat-contact-name', Pango.EllipsizeMode.MIDDLE));
        const size = GLib.format_size_full(file.size, GLib.FormatSizeFlags.IEC_UNITS);
        details.add_child(label(size, 'corner-chat-muted'));
        heading.add_child(icon);
        heading.add_child(details);
        card.add_child(heading);
        const status = label(FILE_STATUS[file.state], `corner-chat-file-status corner-chat-file-${file.state}`);
        status.x_align = Clutter.ActorAlign.START;
        card.add_child(status);
        if (file.error)
            card.add_child(label(file.error, 'corner-chat-notice'));
        const actions = new St.BoxLayout({style_class: 'corner-chat-actions'});
        if (peer && ['available', 'receive_failed'].includes(file.state)) {
            const caption = file.state === 'available' ? '接收' : '重新接收';
            actions.add_child(button(caption, () => this._perform(async () => {
                const path = await this._chooseFile('save', file.name);
                if (!path)
                    return;
                await this._request('receive_file', {peer, id: message.id, path});
                await this._refresh();
            }), 'corner-chat-primary'));
            actions.add_child(button('拒绝', () => this._perform(async () => {
                await this._request('decline_file', {peer, id: message.id});
                await this._refresh();
            })));
        } else if (peer && file.state === 'offer_failed') {
            actions.add_child(button('重试', () => this._perform(async () => {
                await this._request('offer_file', {peer, retry: message.id});
                await this._refresh();
            })));
        } else if (file.state === 'saved' && file.local_path) {
            actions.add_child(button('打开文件夹', () => this._perform(() => {
                const folder = Gio.File.new_for_path(file.local_path).get_parent();
                Gio.AppInfo.launch_default_for_uri(folder.get_uri(), null);
            })));
        }
        if (actions.get_n_children())
            card.add_child(actions);
        group.add_child(card);
    }

    async _chooseFile(operation, name = '') {
        const executable = GLib.build_filenamev([GLib.get_user_data_dir(), 'corner-chat-program', 'choose-file']);
        const process = Gio.Subprocess.new([executable, operation, name],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        const restorePanel = this._mode === 'open';
        if (restorePanel)
            this._setMode('pill');
        this._chooser = process;
        try {
            const output = await new Promise((resolve, reject) => {
                process.communicate_utf8_async(null, this._cancellable, (source, result) => {
                    try {
                        const [, stdout] = source.communicate_utf8_finish(result);
                        if (!source.get_successful())
                            throw new Error('无法打开文件选择器。');
                        resolve(stdout);
                    } catch (error) {
                        reject(error);
                    }
                });
            });
            const result = JSON.parse(output);
            if (result.error)
                throw new Error(result.error);
            return result.path;
        } finally {
            if (this._chooser === process) {
                this._chooser = null;
                if (restorePanel && this._mode === 'pill')
                    this._setMode('open');
            }
        }
    }

    _showLatest() {
        if (this._scrollIdle || this._mode !== 'open' || this._view !== 'thread')
            return;
        this._scrollIdle = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._scrollIdle = 0;
            if (this._mode === 'open' && this._view === 'thread') {
                const adjustment = this._scroll.vadjustment;
                adjustment.set_value(Math.max(0, adjustment.upper - adjustment.page_size));
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _setNotice(text) {
        this._notice.text = text;
        this._notice.visible = Boolean(text);
        this._place();
    }

    async _request(action, args) {
        const generation = this._generation;
        const quitting = action === 'quit';
        const result = await new Promise((resolve, reject) => {
            Gio.DBus.session.call(SERVICE, PATH, SERVICE, 'Request',
                new GLib.Variant('(ss)', [action, JSON.stringify(args)]), null,
                quitting ? Gio.DBusCallFlags.NO_AUTO_START : Gio.DBusCallFlags.NONE,
                action === 'offer_file' ? 16000 : 8000, this._cancellable, (bus, result) => {
                    try {
                        resolve(bus.call_finish(result).deepUnpack()[0]);
                    } catch (error) {
                        if (quitting && (error.matches(Gio.DBusError, Gio.DBusError.NAME_HAS_NO_OWNER) ||
                            error.matches(Gio.DBusError, Gio.DBusError.SERVICE_UNKNOWN)))
                            resolve('{"data":true}');
                        else
                            reject(new Error('本机聊天服务暂不可用。'));
                    }
                });
        });
        if (generation !== this._generation)
            throw new Error('角聊已关闭。');
        const response = JSON.parse(result);
        if (response.error)
            throw new Error(response.error);
        return response.data;
    }

    _quit() {
        if (this._quitting)
            return;
        if (this._busy) {
            this._setNotice('请等当前操作完成后再退出。');
            return;
        }
        this._perform(async () => {
            this._quitting = true;
            this._cancelAutoHide();
            try {
                await this._request('quit', {});
                Main.extensionManager.disableExtension(this.uuid);
            } catch (error) {
                this._quitting = false;
                throw error;
            }
        });
    }

    async _perform(operation) {
        if (this._busy)
            return;
        this._busy = true;
        this._setNotice('');
        const generation = this._generation;
        try {
            await operation();
        } catch (error) {
            if (generation === this._generation)
                this._setNotice(error.message);
        } finally {
            if (generation === this._generation)
                this._busy = false;
        }
    }

    async _refresh() {
        if (this._syncing || this._quitting)
            return;
        this._syncing = true;
        const generation = this._generation;
        const peer = this._peer;
        try {
            const state = await this._request('snapshot', {peer, read: this._mode === 'open' && this._view === 'thread'});
            if (generation !== this._generation)
                return;
            const unread = state.peers.reduce((sum, item) =>
                sum + item.unread + Number(item.status === 'incoming'), 0);
            this._badge.visible = unread > 0;
            this._badge.text = unread > 99 ? '99+' : String(unread);
            if (peer !== this._peer)
                return;
            this._state = {...state, peer};
            if (this._mode === 'open')
                this._render();
            this._place();
        } catch (error) {
            if (generation === this._generation && this._mode === 'open' && !this._notice.visible)
                this._setNotice(error.message);
        } finally {
            if (generation === this._generation)
                this._syncing = false;
        }
    }
}
