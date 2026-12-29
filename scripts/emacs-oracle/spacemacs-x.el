;; -*- lexical-binding: t -*-
;; Spacemacs 的 `SPC x`(text)那一组,在光秃秃的 Emacs 上照原样立起来。函数从 Spacemacs 的源码里现抽,
;; 包从装好的目录里现加载 —— 这里一行都不抄,改了那边这边跟着变。
;; SPACEMACS_DIR = 他的 ~/.emacs.d(只读 layers/ 和 elpa/ 里公开的那些)。
;; 解出来的 Emacs 没带编译器:有代码临时换掉内建函数时会去现编一个跳板,编不出来就报错。
(setq native-comp-enable-subr-trampolines nil native-comp-jit-compilation nil)
(let* ((root (file-name-as-directory (getenv "SPACEMACS_DIR")))
       (packages (car (directory-files (car (last (directory-files (concat root "elpa") t "^[0-9]"))) t "^develop$")))
       (wanted '(spacemacs/align-repeat spacemacs/align-repeat-decimal spacemacs/kill-back-to-indentation
                 spacemacs/sort-lines spacemacs/sort-lines-reverse spacemacs/sort-lines-by-column spacemacs/sort-lines-by-column-reverse
                 spacemacs/uniquify-lines spacemacs/randomize-words spacemacs/randomize-lines spacemacs|create-align-repeat-x)))
  (dolist (name '("dash" "s" "shut-up" "drag-stuff" "string-inflection" "multi-line"))
    (push (car (directory-files packages t (concat "^" name "-[0-9]"))) load-path))
  (with-temp-buffer
    (insert-file-contents (concat root "layers/+spacemacs/spacemacs-defaults/funcs.el"))
    (goto-char (point-min))
    (condition-case nil
        (while t
          (let ((form (read (current-buffer))))
            (when (or (memq (car-safe (cdr-safe form)) wanted) (eq (car-safe form) 'spacemacs|create-align-repeat-x))
              (eval form t))))
      (end-of-file nil))))
(require 'align)
(require 'rect)
(require 'drag-stuff)
(require 'string-inflection)
(require 'multi-line)
(defvar evil-visual-selection nil)
(defun evil-visual-state-p () nil)
;; Spacemacs 的缺省:缩进不用制表符。
(setq-default indent-tabs-mode nil tab-width 2)
(put 'downcase-region 'disabled nil)

;; 连按态:不认的键退出并照常生效,和 spacemacs|define-transient-state 一样。
(defun fid-state (map &rest binds)
  (while binds (define-key map (kbd (pop binds)) (pop binds)))
  map)
(defvar fid-drag
  (fid-state (make-sparse-keymap)
             "j" 'drag-stuff-down "J" 'drag-stuff-down "<down>" 'drag-stuff-down "k" 'drag-stuff-up "K" 'drag-stuff-up "<up>" 'drag-stuff-up
             "h" 'drag-stuff-left "H" 'drag-stuff-left "<left>" 'drag-stuff-left "l" 'drag-stuff-right "L" 'drag-stuff-right "<right>" 'drag-stuff-right
             "q" 'ignore))
(defvar fid-inflect (fid-state (make-sparse-keymap) "i" 'string-inflection-all-cycle))
(defvar fid-multi-line (fid-state (make-sparse-keymap) "n" 'multi-line))
(define-key indent-rigidly-map "h" 'indent-rigidly-left)
(define-key indent-rigidly-map "l" 'indent-rigidly-right)
(define-key indent-rigidly-map "H" 'indent-rigidly-left-to-tab-stop)
(define-key indent-rigidly-map "L" 'indent-rigidly-right-to-tab-stop)

(defun fid-enter (map &optional first)
  "进 MAP 那个连按态;FIRST 是带着进去的那一下。"
  (lambda ()
    (interactive)
    (set-transient-map map t)
    (when first (setq this-command first) (call-interactively first))))
(let ((map (make-sparse-keymap)))
  (define-key global-map (kbd "M-m") (make-sparse-keymap))
  (define-key global-map (kbd "M-m x") map)
  (fid-state map
             "TAB" 'indent-rigidly "u" 'downcase-region "U" 'upcase-region
             "t s" 'transpose-sentences "t p" 'transpose-paragraphs
             "a a" 'align "a c" 'align-current "a r" 'spacemacs/align-repeat "a m" 'spacemacs/align-repeat-math-oper
             "a %" 'spacemacs/align-repeat-percent "a &" 'spacemacs/align-repeat-ampersand
             "a (" 'spacemacs/align-repeat-left-paren "a )" 'spacemacs/align-repeat-right-paren
             "a {" 'spacemacs/align-repeat-left-curly-brace "a }" 'spacemacs/align-repeat-right-curly-brace
             "a [" 'spacemacs/align-repeat-left-square-brace "a ]" 'spacemacs/align-repeat-right-square-brace
             "a ," 'spacemacs/align-repeat-comma "a ." 'spacemacs/align-repeat-decimal "a :" 'spacemacs/align-repeat-colon
             "a ;" 'spacemacs/align-repeat-semicolon "a =" 'spacemacs/align-repeat-equal "a \\" 'spacemacs/align-repeat-backslash
             "a |" 'spacemacs/align-repeat-bar
             "l s" 'spacemacs/sort-lines "l S" 'spacemacs/sort-lines-reverse "l c" 'spacemacs/sort-lines-by-column "l C" 'spacemacs/sort-lines-by-column-reverse
             "l k" 'spacemacs/kill-back-to-indentation "l r" 'spacemacs/randomize-lines "w r" 'spacemacs/randomize-words
             ;; 那边绑的是包里改过名的旧名字(-camelcase / -lower-camelcase / -underscore),现在的名字是这几个。
             "i -" 'string-inflection-kebab-case "i k" 'string-inflection-kebab-case "i c" 'string-inflection-lower-camel-case "i C" 'string-inflection-camel-case
             "i _" 'string-inflection-snake-case "i u" 'string-inflection-snake-case "i U" 'string-inflection-upcase
             "i i" (fid-enter fid-inflect) "n" (fid-enter fid-multi-line) "." (fid-enter fid-drag)
             "J" (fid-enter fid-drag 'drag-stuff-down) "K" (fid-enter fid-drag 'drag-stuff-up)))
